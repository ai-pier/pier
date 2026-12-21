import { createServer } from 'node:http';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ModelCatalogCache,
  modelCatalogFreshMs,
  modelCatalogMaxAgeMs,
} from '../apps/daemon/src/model-catalog-cache.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import type { Adapter, NativeSession, ReplyModels } from '../packages/core/src/index.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const models = (id: string): ReplyModels => ({
  models: [{ id, name: id, efforts: [], acceptsImages: true }],
  controls: { model: true, effort: true },
});

test('model cache SWR deduplicates work, preserves success on failure and reloads metadata after restart', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'pier-model-catalog-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const issues: string[] = [];
  const clock = () => now;
  const cache = new ModelCatalogCache(state, (issue) => issues.push(issue), clock);
  const key = ['device', 'scope-private'];
  let coldCalls = 0;
  const load = async () => {
    coldCalls++;
    return {
      ...models('first'),
      current: { model: 'selection-private' },
      credential: 'secret-private',
    };
  };
  await Promise.all([
    cache.read(key, load, false, 'revision'),
    cache.read(key, load, false, 'revision'),
  ]);
  assert.equal(coldCalls, 1);
  const freshStart = performance.now();
  for (let index = 0; index < 1000; index++) await cache.read(key, load, false, 'revision');
  t.diagnostic(
    `Mean fresh cache lookup: ${((performance.now() - freshStart) / 1000).toFixed(4)} ms`,
  );
  assert.equal(coldCalls, 1);
  now += modelCatalogFreshMs;
  const gate = deferred<ReplyModels>();
  let refreshing = 0;
  const refresh = () => {
    refreshing++;
    return gate.promise;
  };
  const cached = await Promise.all([cache.read(key, refresh), cache.read(key, refresh)]);
  assert.equal(cached[0].models[0].id, 'first');
  assert.equal(refreshing, 1);
  const forced = cache.read(key, refresh, true);
  gate.resolve(models('second'));
  assert.equal((await forced).models[0].id, 'second');
  assert.equal(refreshing, 1);

  const rejected = deferred<ReplyModels>();
  await cache.read(['reply', 'private-session'], load, false, 'session-revision');
  now += modelCatalogFreshMs;
  assert.equal((await cache.read(key, () => rejected.promise)).models[0].id, 'second');
  const failure = cache.read(key, () => rejected.promise, true);
  rejected.reject(new Error('upstream transient error'));
  await assert.rejects(failure, /transient/);
  assert.deepEqual(issues, ['refresh_failed']);
  await cache.close();

  const snapshot = await readFile(join(state, 'model-catalog-cache.json'), 'utf8');
  assert.doesNotMatch(
    snapshot,
    /scope-private|selection-private|private-session|secret-private|credential|"current"/,
  );
  const restarted = new ModelCatalogCache(state, (issue) => issues.push(issue), clock);
  t.after(() => restarted.close());
  const restartedLoad = deferred<ReplyModels>();
  assert.equal((await restarted.read(key, () => restartedLoad.promise)).models[0].id, 'second');
  restartedLoad.resolve(models('third'));
  assert.equal(
    (await restarted.read(key, () => restartedLoad.promise, true)).models[0].id,
    'third',
  );
  now += modelCatalogMaxAgeMs;
  assert.equal((await restarted.read(key, async () => models('expired'))).models[0].id, 'expired');
  assert.deepEqual(issues, ['refresh_failed']);
});

test('HTTP model routes scope reply selections by session and honor SDK refresh', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'pier-model-routes-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const sessions = new Map(
    ['first', 'second'].map((nativeId) => [
      nativeId,
      {
        nativeId,
        title: nativeId,
        cwd: state,
        updatedAt: '2026-01-01T00:00:00Z',
      } satisfies NativeSession,
    ]),
  );
  let generation = 0;
  let replyCalls = 0;
  const adapter: Adapter = {
    agent: 'sample',
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      return { session: sessions.get(id)!, messages: [], access: { mode: 'reply' } };
    },
    async send(id) {
      return { nativeId: id };
    },
    async create() {
      return { nativeId: 'first' };
    },
    async createModels() {
      return models('generation-' + ++generation);
    },
    async replyModels(id) {
      replyCalls++;
      return { ...models('shared-model'), current: { model: id } };
    },
  };
  const service = new PierService([{ source: 'source', adapter }], () => true);
  const journal = new SendJournal(join(state, 'state'));
  const app = buildServer({ service, journal });
  t.after(() => app.close());
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const source = runtimeSourcePrefix('sample', 'source');
  for (const nativeId of ['first', 'second', 'first', 'second'])
    assert.equal((await client.replyModels(source + '.' + nativeId)).current?.model, nativeId);
  assert.equal(replyCalls, 2);
  await client.replyModels(source + '.first', { refresh: true });
  assert.equal(replyCalls, 3);
  assert.equal((await client.createModels('sample', state)).models[0].id, 'generation-1');
  assert.equal((await client.createModels('sample', state)).models[0].id, 'generation-1');
  assert.equal(
    (await client.createModels('sample', state, { refresh: true })).models[0].id,
    'generation-2',
  );
});

test('provider and creation HTTP paths share live discovery and invalidate on provider changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-provider-model-refresh-'));
  let calls = 0;
  const endpoint = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'upstream-' + ++calls }] }));
  });
  await new Promise<void>((done) => endpoint.listen(0, '127.0.0.1', done));
  const upstream = endpoint.address();
  assert.ok(upstream && typeof upstream !== 'string');
  const directory = join(root, 'state');
  const providers = new ProviderStore(directory, {});
  const config = {
    id: 'relay',
    label: 'Relay',
    wireApi: 'openai-responses' as const,
    baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
  };
  providers.upsert(config);
  const journal = new SendJournal(directory);
  const app = buildServer({ providers, journal, service: new PierService([], () => true) });
  t.after(async () => {
    await app.close();
    await new Promise<void>((done) => endpoint.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  assert.equal((await client.providerModels('relay')).models[0].id, 'upstream-1');
  assert.equal(
    (await client.createModels('sample', root, { provider: 'relay' })).models[0].id,
    'upstream-1',
  );
  assert.equal(
    (await client.createModels('sample', root, { provider: 'relay', refresh: true })).models[0].id,
    'upstream-2',
  );
  assert.equal(
    (await client.providerModels('relay', { refresh: true })).models[0].id,
    'upstream-3',
  );
  providers.upsert({ ...config, apiKey: 'fixture-credential' });
  assert.equal((await client.providerModels('relay')).models[0].id, 'upstream-4');
  assert.equal(calls, 4);

  // Static configured models remain readable when upstream /v1/models is unreachable without caching failure.
  providers.upsert({
    id: 'static-only',
    label: 'Static Only',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.invalid/v1',
    defaultModel: 'alpha-1',
    models: ['alpha-1', 'alpha-2'],
  });
  const staticModels = await client.providerModels('static-only');
  assert.deepEqual(
    staticModels.models.map((item) => item.id),
    ['alpha-1', 'alpha-2'],
  );
  assert.equal(staticModels.current?.model, 'alpha-1');
});

test('runtimeSources reports canListModels according to adapter createModels support', async () => {
  const baseAdapter = (agent: string): Adapter => ({
    agent,
    list: async () => [],
    lookup: async (nativeId) => ({ nativeId, title: '', cwd: '', updatedAt: '' }),
    read: async (nativeId) => ({
      session: { nativeId, title: '', cwd: '', updatedAt: '' },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'n1' }),
  });
  const withoutModels: Adapter = baseAdapter('sample-a');
  const withModels: Adapter = {
    ...baseAdapter('sample-b'),
    createModels: async () => models('m1'),
  };
  const service = new PierService(
    [
      { source: 'a', adapter: withoutModels },
      { source: 'b', adapter: withModels },
    ],
    () => true,
  );
  const sources = service.runtimeSources();
  assert.equal(sources.find((s) => s.id === 'sample-a')?.canListModels, undefined);
  assert.equal(sources.find((s) => s.id === 'sample-b')?.canListModels, true);
});
