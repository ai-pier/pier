import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, NativeSession } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { refKey } from '@ai-pier/core/session-ownership';
import { PierClient, PierClientError } from '../../../packages/sdk/src/index.ts';
import { buildServer } from '../src/server.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { SqliteSessionOwnershipStore } from '../src/session-ownership-store.ts';

const nativeSession: NativeSession = {
  nativeId: 'native-one',
  cwd: '/isolated/project',
  title: 'Native',
  updatedAt: '2026-12-18T00:00:00.000Z',
};
const ref = { family: 'sample', storage: '/isolated/native', nativeId: nativeSession.nativeId };

test('HTTP cold daemon restarts retain canonical ownership and reject direct-ID reads/sends with the claimant removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-ownership-http-'));
  let sends = 0;
  const native: Adapter = {
    agent: 'sample',
    nativeSessionRef: (nativeId) => ({ ...ref, nativeId }),
    list: async () => [nativeSession],
    lookup: async () => nativeSession,
    locate: async (nativeId) => ({ nativeId, cwd: nativeSession.cwd }),
    read: async () => ({ session: nativeSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => {
      sends++;
      return { nativeId };
    },
  };
  const owned = { ...nativeSession, nativeId: 'owner-one', title: 'Canonical' };
  const manager: Adapter = {
    ...native,
    agent: 'manager',
    nativeSessionRef: undefined,
    list: async () => [owned],
    lookup: async () => owned,
    read: async () => ({ session: owned, access: { mode: 'reply' }, messages: [] }),
    externalSessionOwnership: async () => ({
      revision: 'v1',
      claims: [{ ref, ownerNativeId: owned.nativeId, evidenceVersion: 'v1' }],
      reservations: [],
      coverage: [{ scope: { family: ref.family, storage: ref.storage }, state: 'complete' }],
    }),
  };
  async function boot(withManager: boolean) {
    const ownership = new SqliteSessionOwnershipStore(directory);
    const events = new EventStore(directory);
    const journal = new SendJournal(directory);
    const bindings = [
      { adapter: native, source: ref.storage },
      ...(withManager ? [{ adapter: manager, source: '/isolated/manager' }] : []),
    ];
    const service = new PierService(bindings, () => true, { ownership });
    const app = buildServer({ service, journal, events, plugins: [] });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const nativeId =
      service.runtimeRoots().find(({ agent }) => agent === native.agent)!.sourcePrefix +
      '.' +
      nativeSession.nativeId;
    return {
      client,
      nativeId,
      async close() {
        await app.close();
        events.close();
        await ownership.close();
      },
    };
  }
  const first = await boot(true);
  let second: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    const canonical = (await first.client.list()).sessions;
    assert.equal(canonical.length, 1);
    assert.equal(canonical[0].agent, manager.agent);
    const denied = (error: unknown) =>
      error instanceof PierClientError &&
      error.status === 409 &&
      error.code === 'session_owned_elsewhere';
    await assert.rejects(first.client.read(first.nativeId), denied);
    await assert.rejects(
      first.client.send(first.nativeId, 'never native', 'aaaaaaaa-0000-4000-8000-000000000001'),
      denied,
    );
    const nativeId = first.nativeId;
    await first.close();
    second = await boot(false);
    assert.equal(second.nativeId, nativeId);
    // Direct public-ID access deliberately precedes any list/open on the new daemon.
    await assert.rejects(second.client.read(nativeId), denied);
    await assert.rejects(
      second.client.send(nativeId, 'never replay', 'aaaaaaaa-0000-4000-8000-000000000002'),
      denied,
    );
    assert.equal((await second.client.list()).sessions.length, 0);
    assert.equal(sends, 0);
  } finally {
    if (second) await second.close();
    else await first.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('slow native runtime listing never blocks server listen/readyz while persisted ownership stays fail-closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-ownership-http-slow-'));
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let listStarted!: () => void;
  const listEntered = new Promise<void>((resolve) => {
    listStarted = resolve;
  });
  const scans: string[] = [];
  const slowNative: Adapter = {
    agent: 'sample',
    nativeSessionRef: (nativeId) => ({ ...ref, nativeId }),
    list: async (_reportIssue, scan) => {
      scans.push(scan ?? 'default');
      listStarted();
      await listGate;
      return [nativeSession];
    },
    lookup: async () => nativeSession,
    locate: async (nativeId) => ({ nativeId, cwd: nativeSession.cwd }),
    read: async () => ({ session: nativeSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
  };
  const ownership = new SqliteSessionOwnershipStore(directory);
  const events = new EventStore(directory);
  const journal = new SendJournal(directory);
  const service = new PierService([{ adapter: slowNative, source: ref.storage }], () => true, {
    ownership,
  });
  const nativeId =
    service.runtimeRoots().find(({ agent }) => agent === slowNative.agent)!.sourcePrefix +
    '.' +
    nativeSession.nativeId;
  await ownership.commit({
    upserts: [
      {
        key: refKey(ref),
        ref,
        owner: { source: 'manager.deadbeef', nativeId: 'owner-one' },
        evidenceVersion: 'v1',
      },
    ],
    releases: [],
  });
  const app = buildServer({ service, journal, events, plugins: [] });
  try {
    const startedAt = performance.now();
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    assert.ok(
      performance.now() - startedAt < 2000,
      'app.listen must not block on slow external runtime scans',
    );
    await listEntered;
    const readyz = await fetch(baseUrl + '/readyz');
    assert.equal(readyz.status, 200);
    const diag = await fetch(baseUrl + '/api/plugins/diagnostics', {
      headers: { Authorization: `Bearer ${journal.token}` },
    });
    assert.equal(diag.status, 200);
    assert.deepEqual((await diag.json()).failures, []);
    const client = new PierClient({ baseUrl, token: journal.token });
    await assert.rejects(client.read(nativeId), (error: unknown) => {
      return (
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'session_owned_elsewhere'
      );
    });
    assert.deepEqual(scans, ['indexed']);
    releaseList();
    assert.equal((await client.list()).sessions.length, 0);
  } finally {
    releaseList();
    await app.close();
    events.close();
    await ownership.close();
    await rm(directory, { recursive: true, force: true });
  }
});
