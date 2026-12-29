import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeModelServiceTiers,
  normalizeServiceTierId,
  validateReplySettings,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { ModelCatalogCache } from '../apps/daemon/src/model-catalog-cache.ts';
import { assembleProviderModels } from '../apps/daemon/src/provider-models.ts';
import { buildCliReplySettings } from '../apps/daemon/src/cli-session-helpers.ts';
import { normalizeIdentitySettings } from '../apps/daemon/src/storage/message-identity.ts';
import {
  computeQueueRequestDigest,
  hasExplicitQueueReplySettings,
} from '../apps/daemon/src/session-queue-types.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test('Core serviceTier normalizers and validateReplySettings enforce contract with backward compatibility', () => {
  assert.equal(normalizeServiceTierId('  fast '), 'fast');
  assert.equal(normalizeServiceTierId('flex_v2'), 'flex_v2');
  assert.equal(normalizeServiceTierId(''), undefined);
  assert.equal(normalizeServiceTierId('bad tier!'), undefined);

  assert.equal(normalizeModelServiceTiers(undefined), undefined);
  assert.equal(normalizeModelServiceTiers([]), undefined);
  assert.deepEqual(
    normalizeModelServiceTiers([
      { id: ' fast ', name: ' Fast ', description: 'Faster responses' },
      { id: 'fast', description: 'ignored duplicate' },
      { id: 'flex', description: 'Lower cost' },
      { id: 'bad tier!' },
    ]),
    [
      { id: 'fast', name: 'Fast', description: 'Faster responses' },
      { id: 'flex', description: 'Lower cost' },
    ],
  );

  const catalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: true },
    current: { model: 'gpt-5.4', effort: 'medium' },
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        efforts: [{ id: 'medium', description: '' }],
        serviceTiers: [
          { id: 'fast', name: 'Fast', description: 'Faster responses' },
          { id: 'flex', name: 'Flex', description: 'Lower cost' },
        ],
        defaultServiceTier: 'fast',
      },
      {
        id: 'legacy-model',
        name: 'Legacy Model',
        efforts: [],
      },
    ],
  };

  assert.doesNotThrow(() =>
    validateReplySettings(catalog, { model: 'gpt-5.4', serviceTier: 'fast' }, false),
  );
  assert.doesNotThrow(() => validateReplySettings(catalog, { serviceTier: 'flex' }, false));
  // Legacy settings without serviceTier stay valid on models without serviceTiers.
  assert.doesNotThrow(() => validateReplySettings(catalog, { model: 'legacy-model' }, false));
  assert.throws(
    () => validateReplySettings(catalog, { model: 'gpt-5.4', serviceTier: 'unknown' }, false),
    { code: 'reply_settings_invalid' },
  );
  assert.throws(
    () => validateReplySettings(catalog, { model: 'legacy-model', serviceTier: 'fast' }, false),
    { code: 'reply_settings_invalid' },
  );
  assert.throws(
    () =>
      validateReplySettings(
        { ...catalog, controls: { model: true, effort: true, serviceTier: false } },
        { serviceTier: 'fast' },
        false,
      ),
    { code: 'reply_settings_unavailable' },
  );
});

test('ModelCatalogCache persists serviceTiers/controls.serviceTier and loads legacy snapshots seamlessly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-tier-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const now = Date.parse('2026-12-29T00:00:00.000Z');
  const issues: string[] = [];
  const cache = new ModelCatalogCache(
    dir,
    (code) => issues.push(code),
    () => now,
  );

  const catalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: true },
    current: { model: 'gpt-5.4', serviceTier: 'fast' },
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        efforts: [{ id: 'high', description: 'Deep' }],
        serviceTiers: [
          { id: 'fast', name: 'Fast', description: 'Fast Mode' },
          { id: 'flex', description: 'Flex Mode' },
        ],
        defaultServiceTier: 'fast',
      },
    ],
  };

  await cache.read(['codex', '/repo'], async () => catalog, false, 'rev-1');
  await cache.close();

  const reloaded = new ModelCatalogCache(
    dir,
    (code) => issues.push(code),
    () => now + 1_000,
  );
  t.after(() => reloaded.close());
  const cached = await reloaded.read(['codex', '/repo'], async () => {
    throw new Error('should hit warm persisted cache');
  });
  assert.equal(cached.controls?.serviceTier, true);
  assert.equal(cached.models[0]?.defaultServiceTier, 'fast');
  assert.deepEqual(cached.models[0]?.serviceTiers, [
    { id: 'fast', name: 'Fast', description: 'Fast Mode' },
    { id: 'flex', description: 'Flex Mode' },
  ]);
  assert.deepEqual(issues, []);

  // Legacy persisted snapshot without serviceTiers or controls.serviceTier still loads cleanly.
  const raw = JSON.parse(await readFile(join(dir, 'model-catalog-cache.json'), 'utf8')) as Array<{
    key: string;
    updatedAt: number;
    catalog: Record<string, unknown>;
  }>;
  const legacyDir = await mkdtemp(join(tmpdir(), 'pier-tier-legacy-'));
  t.after(() => rm(legacyDir, { recursive: true, force: true }));
  await writeFile(
    join(legacyDir, 'model-catalog-cache.json'),
    JSON.stringify([
      {
        key: raw[0]!.key,
        updatedAt: now,
        catalog: {
          models: [{ id: 'old-model', name: 'Old', efforts: [] }],
          controls: { model: true, effort: false },
        },
      },
    ]),
  );
  const legacyIssues: string[] = [];
  const legacyCache = new ModelCatalogCache(
    legacyDir,
    (code) => legacyIssues.push(code),
    () => now + 1_000,
  );
  t.after(() => legacyCache.close());
  const loadedLegacy = await legacyCache.read(['codex', '/repo'], async () => {
    throw new Error('should hit legacy snapshot');
  });
  assert.equal(loadedLegacy.models[0]?.id, 'old-model');
  assert.equal(loadedLegacy.controls?.serviceTier, undefined);
  assert.deepEqual(legacyIssues, []);
});

test('Daemon HTTP + SDK + SessionSummaryProjector + Queue + Fork pass serviceTier end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-tier-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sessions = new Map<string, NativeSession>([
    [
      's1',
      {
        nativeId: 's1',
        title: 'Fast Mode Session',
        cwd: dir,
        updatedAt: '2026-12-29T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const receivedSends: Array<{ nativeId: string; settings?: ReplySettings }> = [];
  const receivedCreates: Array<{ settings?: ReplySettings }> = [];
  const receivedForks: Array<{ nativeId: string; settings?: ReplySettings }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      return {
        session: sessions.get(id)!,
        messages: [],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
      };
    },
    async replyModels() {
      return {
        controls: { model: true, effort: true, serviceTier: true },
        current: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
        models: [
          {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            efforts: [{ id: 'high', description: 'High' }],
            serviceTiers: [
              { id: 'fast', name: 'Fast', description: 'Fast Mode' },
              { id: 'flex', name: 'Flex', description: 'Flex Mode' },
            ],
            defaultServiceTier: 'fast',
          },
        ],
      };
    },
    async createModels() {
      return this.replyModels!('s1');
    },
    async send(nativeId, _text, _images, settings) {
      receivedSends.push({ nativeId, settings });
      return { nativeId };
    },
    async create(_cwd, _text, _images, settings) {
      receivedCreates.push({ settings });
      const nativeId = 's-created';
      sessions.set(nativeId, {
        nativeId,
        title: 'Created',
        cwd: dir,
        updatedAt: '2026-12-29T00:01:00.000Z',
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async fork(nativeId, options) {
      receivedForks.push({ nativeId, settings: options.settings });
      const forkedId = 's-forked';
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: 'Forked',
        cwd: dir,
        updatedAt: '2026-12-29T00:02:00.000Z',
        activity: { state: 'idle' },
      });
      return { nativeId: forkedId };
    },
  };

  const service = new PierService([{ source: 'src', adapter }], () => true);
  const journal = new SendJournal(join(dir, 'state'));
  const app = buildServer({ service, journal });
  t.after(() => app.close());
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sid = runtimeSourcePrefix('codex', 'src') + '.s1';

  // 1. replyModels surfaces serviceTiers, defaultServiceTier, controls.serviceTier, current.serviceTier
  const catalog = await client.replyModels(sid);
  assert.equal(catalog.controls?.serviceTier, true);
  assert.equal(catalog.current?.serviceTier, 'fast');
  assert.equal(catalog.models[0]?.defaultServiceTier, 'fast');
  assert.deepEqual(
    catalog.models[0]?.serviceTiers?.map((t) => t.id),
    ['fast', 'flex'],
  );

  // 2. send with serviceTier only passes schema validation and reaches adapter
  const sendReqId = randomUUID();
  await client.send(sid, 'hello fast', sendReqId, { settings: { serviceTier: 'fast' } });
  assert.equal(receivedSends.length, 1);
  assert.deepEqual(receivedSends[0]?.settings, { serviceTier: 'fast' });

  // Idempotency digest rejects same requestId with a different serviceTier
  await assert.rejects(
    () => client.send(sid, 'hello fast', sendReqId, { settings: { serviceTier: 'flex' } }),
    (err: unknown) => (err as { code?: string }).code === 'request_conflict',
  );

  // 3. SessionSummaryProjector exposes serviceTier on session catalog summary
  const list = await client.list();
  assert.equal(list.sessions.find((s) => s.id === sid)?.serviceTier, 'fast');

  // 4. create and fork pass serviceTier cleanly
  await client.create('codex', dir, 'start fast', randomUUID(), {
    settings: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
  });
  assert.deepEqual(receivedCreates[0]?.settings, {
    model: 'gpt-5.4',
    effort: 'high',
    serviceTier: 'fast',
  });

  await client.fork(sid, randomUUID(), {
    text: 'fork flex',
    settings: { model: 'gpt-5.4', serviceTier: 'flex' },
  });
  assert.deepEqual(receivedForks[0]?.settings, { model: 'gpt-5.4', serviceTier: 'flex' });

  // 5. Daemon queue digest + hasExplicitQueueReplySettings include serviceTier
  assert.equal(hasExplicitQueueReplySettings({ serviceTier: 'fast' }), true);
  assert.deepEqual(normalizeIdentitySettings({ model: 'm', effort: 'high' }), {
    model: 'm',
    effort: 'high',
  });
  assert.notEqual(
    computeQueueRequestDigest({ text: 'hi', settings: { serviceTier: 'fast' } }),
    computeQueueRequestDigest({ text: 'hi', settings: { serviceTier: 'flex' } }),
  );

  // 6. Provider catalog assembly preserves serviceTiers only when declared
  const providerWithTiers = assembleProviderModels({ defaultModel: 'm1' }, [
    {
      id: 'm1',
      serviceTiers: [{ id: 'fast', name: 'Fast' }],
      defaultServiceTier: 'fast',
    },
  ]);
  assert.equal(providerWithTiers.controls?.serviceTier, true);
  assert.equal(providerWithTiers.models[0]?.defaultServiceTier, 'fast');
  const providerWithoutTiers = assembleProviderModels({ defaultModel: 'm2' }, [{ id: 'm2' }]);
  assert.equal(providerWithoutTiers.controls?.serviceTier, undefined);
  assert.equal(providerWithoutTiers.models[0]?.serviceTiers, undefined);

  // 7. CLI reply settings builder includes serviceTier
  assert.deepEqual(buildCliReplySettings({ model: 'gpt-5.4', serviceTier: 'fast' }), {
    model: 'gpt-5.4',
    serviceTier: 'fast',
  });
  assert.equal(buildCliReplySettings({}), undefined);
});

test('PierService rejects serviceTier on native-managed adapter without replyModels/createModels', async () => {
  const managedAdapter: Adapter = {
    agent: 'managed',
    list: async () => [{ nativeId: 'n1', title: 'M', cwd: '/tmp', updatedAt: '' }],
    lookup: async (nativeId) => ({ nativeId, title: 'M', cwd: '/tmp', updatedAt: '' }),
    read: async (nativeId) => ({
      session: { nativeId, title: 'M', cwd: '/tmp', updatedAt: '' },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'n2' }),
  };
  const service = new PierService([{ source: 'm', adapter: managedAdapter }], () => true);
  const sid = runtimeSourcePrefix('managed', 'm') + '.n1';

  const preparedSend = await service.prepareSend(sid, 'hi', undefined, { serviceTier: 'fast' });
  await assert.rejects(
    () => preparedSend.deliver(),
    (err: unknown) => {
      const e = err as { code?: string; details?: { reason?: string; fields?: string[] } };
      return (
        e.code === 'reply_settings_unavailable' &&
        e.details?.reason === 'managed' &&
        Array.isArray(e.details?.fields) &&
        e.details.fields.includes('serviceTier')
      );
    },
  );
});
