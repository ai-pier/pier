import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  normalizeModelServiceTiers,
  normalizeReplySettings,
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
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildCliReplySettings } from '../apps/daemon/src/cli-session-helpers.ts';
import { normalizeIdentitySettings } from '../apps/daemon/src/storage/message-identity.ts';
import {
  computeLegacyQueueRequestDigest,
  computeQueueRequestDigest,
  hasExplicitQueueReplySettings,
  resolveLegacyQueueRequestDigest,
} from '../apps/daemon/src/session-queue-types.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { sanitizeForkModelAndEffort } from '../apps/daemon/src/server/fork-settings.ts';

test('Core serviceTier normalizers and validateReplySettings enforce contract with backward compatibility', () => {
  assert.equal(normalizeServiceTierId('  fast '), 'fast');
  assert.equal(normalizeServiceTierId('flex_v2'), 'flex_v2');
  assert.equal(normalizeServiceTierId(''), undefined);
  assert.equal(normalizeServiceTierId('bad tier!'), undefined);
  assert.throws(() => normalizeReplySettings({ serviceTier: 'bad tier' }), {
    code: 'invalid_request',
  });
  assert.deepEqual(normalizeReplySettings({ serviceTier: ' fast ' }), { serviceTier: 'fast' });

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

  // Legacy unversioned array snapshot (pre-schemaVersion 2) is invalidated once on startup
  // so fresh authoritative serviceTier capabilities are loaded without manual cache clearing.
  const raw = JSON.parse(await readFile(join(dir, 'model-catalog-cache.json'), 'utf8')) as {
    schemaVersion: number;
    entries: Array<{
      key: string;
      updatedAt: number;
      catalog: Record<string, unknown>;
    }>;
  };
  assert.equal(raw.schemaVersion, 2);
  const legacyDir = await mkdtemp(join(tmpdir(), 'pier-tier-legacy-'));
  t.after(() => rm(legacyDir, { recursive: true, force: true }));
  await writeFile(
    join(legacyDir, 'model-catalog-cache.json'),
    JSON.stringify([
      {
        key: raw.entries[0]!.key,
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
  assert.deepEqual(legacyIssues, ['snapshot_schema_invalidated']);
  let legacyReloads = 0;
  const loadedLegacy = await legacyCache.read(['codex', '/repo'], async () => {
    legacyReloads += 1;
    return {
      models: [{ id: 'fresh-no-tier-model', name: 'Fresh No Tier', efforts: [] }],
      controls: { model: true, effort: false },
    };
  });
  assert.equal(legacyReloads, 1);
  assert.equal(loadedLegacy.models[0]?.id, 'fresh-no-tier-model');
  assert.equal(loadedLegacy.controls?.serviceTier, undefined);
  // Models legitimately lacking serviceTiers still hit warm schemaVersion 2 cache cleanly.
  const hitWithoutTier = await legacyCache.read(['codex', '/repo'], async () => {
    throw new Error('should hit schemaVersion 2 cache even when model has no serviceTiers');
  });
  assert.equal(hitWithoutTier.models[0]?.id, 'fresh-no-tier-model');
});

test('Daemon HTTP + SDK: serviceTier fail-closed validation across Create/Send/Queue/Fork (native + proxy), summary projector model switch & legacy SQLite queue digest', async (t) => {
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
    [
      's-proxy',
      {
        nativeId: 's-proxy',
        title: 'Proxy Session',
        cwd: dir,
        updatedAt: '2026-12-29T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const sessionProviders = new Map<string, string>([['s-proxy', 'relay-ext']]);
  const receivedSends: Array<{ nativeId: string; settings?: ReplySettings }> = [];
  const receivedCreates: Array<{ settings?: ReplySettings }> = [];
  const receivedForks: Array<{ nativeId: string; settings?: ReplySettings }> = [];

  const nativeCatalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: true },
    current: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        isDefault: true,
        efforts: [
          { id: 'low', description: 'Low' },
          { id: 'high', description: 'High' },
        ],
        serviceTiers: [
          { id: 'fast', name: 'Fast', description: 'Fast Mode' },
          { id: 'flex', name: 'Flex', description: 'Flex Mode' },
        ],
        defaultServiceTier: 'fast',
      },
      {
        id: 'mini',
        name: 'Mini',
        efforts: [],
      },
    ],
  };

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    sessionProvider(nativeId) {
      return sessionProviders.get(nativeId);
    },
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      const boundProvider = sessionProviders.get(id);
      return {
        session: sessions.get(id)!,
        messages: [],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        ...(boundProvider && { provider: boundProvider }),
        replySelection:
          id === 's-proxy'
            ? { model: 'proxy-fast', provider: 'relay-ext' }
            : { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
      };
    },
    async replyModels() {
      return nativeCatalog;
    },
    async createModels() {
      return nativeCatalog;
    },
    async send(nativeId, _text, _images, settings) {
      receivedSends.push({ nativeId, settings });
      return { nativeId };
    },
    async create(_cwd, _text, _images, settings) {
      receivedCreates.push({ settings });
      const nativeId = 's-created-' + receivedCreates.length;
      sessions.set(nativeId, {
        nativeId,
        title: 'Created',
        cwd: dir,
        updatedAt: '2026-12-29T00:01:00.000Z',
        activity: { state: 'idle' },
      });
      if (settings?.provider) sessionProviders.set(nativeId, settings.provider);
      return { nativeId };
    },
    async fork(nativeId, options) {
      receivedForks.push({ nativeId, settings: options.settings });
      const forkedId = 's-forked-' + receivedForks.length;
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

  // Second runtime without serviceTiers (for cross-runtime inherited strip vs explicit reject test)
  const plainCreates: Array<{ settings?: ReplySettings }> = [];
  const plainAdapter: Adapter = {
    agent: 'plain',
    async list() {
      return [];
    },
    async lookup(id) {
      return { nativeId: id, title: 'Plain', cwd: dir, updatedAt: '2026-12-29T00:00:00.000Z' };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Plain',
          cwd: dir,
          updatedAt: '2026-12-29T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        messages: [],
        access: { mode: 'reply' },
      };
    },
    async createModels() {
      return {
        controls: { model: true, effort: false },
        models: [{ id: 'plain-1', name: 'Plain 1', isDefault: true, efforts: [] }],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
    async create(_cwd, _text, _images, settings) {
      plainCreates.push({ settings });
      return { nativeId: 'p-' + plainCreates.length };
    },
  };

  const stateDir = join(dir, 'state');
  const providers = new ProviderStore(stateDir, {});
  providers.registerExtension('test-relay-ext', {
    providers: [
      {
        id: 'relay-ext',
        label: 'Relay Ext',
        wireApi: 'openai-responses',
        baseUrl: 'https://relay.example.test/v1',
        defaultModel: 'proxy-fast',
        listModels: async () => [
          {
            id: 'proxy-fast',
            name: 'Proxy Fast',
            serviceTiers: [{ id: 'fast', name: 'Fast' }],
            defaultServiceTier: 'fast',
          },
          {
            id: 'proxy-plain',
            name: 'Proxy Plain',
          },
        ],
      },
    ],
  });

  const service = new PierService(
    [
      { source: 'src', adapter: codexAdapter },
      { source: 'plain-src', adapter: plainAdapter },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const app = buildServer({ service, journal, providers });
  t.after(() => app.close());
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sid = runtimeSourcePrefix('codex', 'src') + '.s1';
  const proxySid = runtimeSourcePrefix('codex', 'src') + '.s-proxy';

  // 1. replyModels surfaces serviceTiers, defaultServiceTier, controls.serviceTier, current.serviceTier
  const catalog = await client.replyModels(sid);
  assert.equal(catalog.controls?.serviceTier, true);
  assert.equal(catalog.current?.serviceTier, 'fast');
  assert.equal(catalog.models[0]?.defaultServiceTier, 'fast');
  assert.deepEqual(
    catalog.models[0]?.serviceTiers?.map((t) => t.id),
    ['fast', 'flex'],
  );

  // 2. P1-1: Invalid syntax ("bad tier") rejected with 400 across Create / Send / Queue / Fork (0 adapter calls)
  for (const attempt of [
    () =>
      client.create('codex', dir, 'bad syntax', randomUUID(), {
        settings: { model: 'gpt-5.4', serviceTier: 'bad tier' },
      }),
    () =>
      client.send(sid, 'bad syntax', randomUUID(), {
        settings: { model: 'gpt-5.4', serviceTier: 'bad tier' },
      }),
    () =>
      client.send(sid, 'bad syntax queue', randomUUID(), {
        delivery: { mode: 'queue' },
        settings: { model: 'gpt-5.4', serviceTier: 'bad tier' },
      }),
    () =>
      client.fork(sid, randomUUID(), {
        text: 'bad syntax fork',
        settings: { model: 'gpt-5.4', serviceTier: 'bad tier' },
      }),
  ]) {
    await assert.rejects(attempt, (err: unknown) => (err as { status?: number }).status === 400);
  }
  assert.equal(receivedCreates.length, 0);
  assert.equal(receivedSends.length, 0);
  assert.equal(receivedForks.length, 0);

  // 3. P1-1: Unsupported native serviceTier (gpt-5.4+unknown, mini+fast) fails closed with 409 on Create/Send/Queue/Fork (0 adapter calls, 0 queued rows)
  const invalidNativeCases: ReplySettings[] = [
    { model: 'gpt-5.4', serviceTier: 'unknown' },
    { model: 'mini', serviceTier: 'fast' },
  ];
  for (const badSettings of invalidNativeCases) {
    await assert.rejects(
      () => client.create('codex', dir, 'nope', randomUUID(), { settings: badSettings }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () => client.send(sid, 'nope', randomUUID(), { settings: badSettings }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () =>
        client.send(sid, 'nope queue', randomUUID(), {
          delivery: { mode: 'queue' },
          settings: badSettings,
        }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () => client.fork(sid, randomUUID(), { text: 'nope fork', settings: badSettings }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
  }
  assert.equal(receivedCreates.length, 0);
  assert.equal(receivedSends.length, 0);
  assert.equal(receivedForks.length, 0);
  assert.equal((await journal.sessionQueue.listActive(sid)).length, 0);

  // 4. P1-1: Proxy Create / Send / Queue / Fork reject unsupported serviceTier even WITHOUT effort!
  for (const badProxy of [
    { provider: 'relay-ext', model: 'proxy-fast', serviceTier: 'unknown' },
    { provider: 'relay-ext', model: 'proxy-plain', serviceTier: 'fast' },
  ] satisfies ReplySettings[]) {
    await assert.rejects(
      () => client.create('codex', dir, 'proxy nope', randomUUID(), { settings: badProxy }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    const { provider: _p, ...sendBadProxy } = badProxy;
    await assert.rejects(
      () => client.send(proxySid, 'proxy nope', randomUUID(), { settings: sendBadProxy }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () =>
        client.send(proxySid, 'proxy nope queue', randomUUID(), {
          delivery: { mode: 'queue' },
          settings: sendBadProxy,
        }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () => client.fork(proxySid, randomUUID(), { text: 'proxy nope fork', settings: badProxy }),
      (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
    );
  }
  assert.equal(receivedCreates.length, 0);
  assert.equal(receivedSends.length, 0);
  assert.equal(receivedForks.length, 0);

  // 5. Valid native & proxy sends / creates / forks pass cleanly
  const sendReqId = randomUUID();
  await client.send(sid, 'hello fast', sendReqId, {
    settings: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
  });
  assert.equal(receivedSends.length, 1);
  assert.deepEqual(receivedSends[0]?.settings, {
    model: 'gpt-5.4',
    effort: 'high',
    serviceTier: 'fast',
  });

  // Idempotency digest rejects same requestId with a different serviceTier
  await assert.rejects(
    () =>
      client.send(sid, 'hello fast', sendReqId, {
        settings: { model: 'gpt-5.4', effort: 'high', serviceTier: 'flex' },
      }),
    (err: unknown) => (err as { code?: string }).code === 'request_conflict',
  );

  // 6. P1-2: SessionSummaryProjector clears stale effort & serviceTier when switching models!
  const listAfterFast = await client.list();
  const s1Fast = listAfterFast.sessions.find((s) => s.id === sid);
  assert.equal(s1Fast?.model, 'gpt-5.4');
  assert.equal(s1Fast?.effort, 'high');
  assert.equal(s1Fast?.serviceTier, 'fast');

  // Switch model to `mini` (no effort, no serviceTier) -> stale high/fast MUST be cleared!
  await client.send(sid, 'switch to mini', randomUUID(), { settings: { model: 'mini' } });
  const listAfterMini = await client.list();
  const s1Mini = listAfterMini.sessions.find((s) => s.id === sid);
  assert.equal(s1Mini?.model, 'mini');
  assert.equal(s1Mini?.effort, undefined, 'switching model must clear stale effort');
  assert.equal(s1Mini?.serviceTier, undefined, 'switching model must clear stale serviceTier');

  // Same-model incremental update preserves model & serviceTier while updating effort
  await client.send(sid, 'back to fast', randomUUID(), {
    settings: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
  });
  await client.send(sid, 'lower effort only', randomUUID(), { settings: { effort: 'low' } });
  const listAfterSameModel = await client.list();
  const s1Same = listAfterSameModel.sessions.find((s) => s.id === sid);
  assert.equal(s1Same?.model, 'gpt-5.4');
  assert.equal(s1Same?.effort, 'low');
  assert.equal(s1Same?.serviceTier, 'fast');

  // Valid proxy create + send + fork succeed
  await client.create('codex', dir, 'start proxy fast', randomUUID(), {
    settings: { provider: 'relay-ext', model: 'proxy-fast', serviceTier: 'fast' },
  });
  assert.deepEqual(receivedCreates[0]?.settings, {
    provider: 'relay-ext',
    model: 'proxy-fast',
    serviceTier: 'fast',
  });
  await client.send(proxySid, 'proxy fast send', randomUUID(), {
    settings: { model: 'proxy-fast', serviceTier: 'fast' },
  });
  await client.fork(sid, randomUUID(), {
    text: 'fork flex',
    settings: { model: 'gpt-5.4', serviceTier: 'flex' },
  });
  assert.deepEqual(receivedForks[0]?.settings, { model: 'gpt-5.4', serviceTier: 'flex' });

  // Cross-runtime & cross-provider fork (P1-B):
  // 1) Same-runtime cross-provider fork explicitly requesting serviceTier: 'fast' on proxy-plain
  //    MUST reject 409 even though parent session `sid` had serviceTier: 'fast'!
  const forksBeforeCrossProvider = receivedForks.length;
  await assert.rejects(
    () =>
      client.fork(sid, randomUUID(), {
        text: 'cross provider explicit unsupported fast',
        settings: { provider: 'relay-ext', model: 'proxy-plain', serviceTier: 'fast' },
      }),
    (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
  );
  assert.equal(receivedForks.length, forksBeforeCrossProvider);

  // 2) Cross-provider fork without explicit serviceTier succeeds cleanly without carrying stale tier
  await client.fork(sid, randomUUID(), {
    text: 'cross provider clean inherit',
    settings: { provider: 'relay-ext', model: 'proxy-plain' },
  });
  assert.equal(receivedForks.length, forksBeforeCrossProvider + 1);
  assert.equal(receivedForks.at(-1)?.settings?.serviceTier, undefined);

  // 3) Cross-runtime fork without explicit serviceTier succeeds cleanly; explicitly passing 'fast'
  //    (matching parent) or 'unknown' on plain runtime MUST fail closed with 409!
  await client.fork(sid, randomUUID(), {
    agent: 'plain',
    text: 'cross runtime inherit',
    settings: { model: 'gpt-5.4' },
  });
  assert.equal(plainCreates.length, 1);
  assert.equal(plainCreates[0]?.settings?.serviceTier, undefined);
  await assert.rejects(
    () =>
      client.fork(sid, randomUUID(), {
        agent: 'plain',
        text: 'cross runtime explicit parent-matching fast',
        settings: { model: 'gpt-5.4', serviceTier: 'fast' },
      }),
    (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
  );
  await assert.rejects(
    () =>
      client.fork(sid, randomUUID(), {
        agent: 'plain',
        text: 'cross runtime explicit bad',
        settings: { serviceTier: 'unknown' },
      }),
    (err: unknown) => (err as { code?: string }).code === 'reply_settings_invalid',
  );
  assert.equal(plainCreates.length, 1);

  // Programmatic non-explicit inherited tier (`explicitServiceTier: false`) is cleanly stripped
  const strippedInherited = await sanitizeForkModelAndEffort({
    service,
    providerStore: providers,
    sourceId: sid,
    sourceProviderId: 'native',
    sourceModel: 'gpt-5.4',
    explicitServiceTier: false,
    targetAgent: 'codex',
    targetProviderId: 'relay-ext',
    targetCwd: dir,
    crossRuntime: false,
    settings: { provider: 'relay-ext', model: 'proxy-plain', serviceTier: 'fast' },
  });
  assert.deepEqual(strippedInherited, { provider: 'relay-ext', model: 'proxy-plain' });

  // 7. P1-4: Legacy v1 SQLite queue row without serviceTier must NEVER deduplicate a replay carrying serviceTier!
  const legacyReqId = randomUUID();
  const legacyBaseInput = { text: 'legacy queued msg', settings: { model: 'gpt-5.4' } };
  const v1Digest = computeLegacyQueueRequestDigest(legacyBaseInput);
  await journal.sessionQueue.enqueue({
    sessionId: sid,
    requestId: legacyReqId,
    payload: {
      text: legacyBaseInput.text,
      settings: legacyBaseInput.settings,
      isHumanSend: true,
      sender: { kind: 'user' },
      digest: v1Digest,
    },
  });
  // Exact tier-less replay still hits idempotent dedupe (backward compatibility preserved)
  const tierlessReplay = await journal.sessionQueue.enqueue({
    sessionId: sid,
    requestId: legacyReqId,
    legacyDigest: resolveLegacyQueueRequestDigest(legacyBaseInput),
    payload: {
      text: legacyBaseInput.text,
      settings: legacyBaseInput.settings,
      isHumanSend: true,
      sender: { kind: 'user' },
      digest: computeQueueRequestDigest(legacyBaseInput),
    },
  });
  assert.equal(tierlessReplay.deduplicated, true);

  // Replay adding serviceTier: 'fast' MUST throw 409 request_conflict (both via resolveLegacyQueueRequestDigest and even if legacyDigest is forced!)
  const withTierInput = {
    text: legacyBaseInput.text,
    settings: { model: 'gpt-5.4', serviceTier: 'fast' },
  };
  assert.equal(resolveLegacyQueueRequestDigest(withTierInput), undefined);
  await assert.rejects(
    () =>
      journal.sessionQueue.enqueue({
        sessionId: sid,
        requestId: legacyReqId,
        legacyDigest: computeLegacyQueueRequestDigest(withTierInput),
        payload: {
          text: withTierInput.text,
          settings: withTierInput.settings,
          isHumanSend: true,
          sender: { kind: 'user' },
          digest: computeQueueRequestDigest(withTierInput),
        },
      }),
    (err: unknown) => err instanceof PierError && err.code === 'request_conflict',
  );

  // 8. Queue digest, provider assembly & CLI helpers
  assert.equal(hasExplicitQueueReplySettings({ serviceTier: 'fast' }), true);
  assert.deepEqual(normalizeIdentitySettings({ model: 'm', effort: 'high' }), {
    model: 'm',
    effort: 'high',
  });
  assert.notEqual(
    computeQueueRequestDigest({ text: 'hi', settings: { serviceTier: 'fast' } }),
    computeQueueRequestDigest({ text: 'hi', settings: { serviceTier: 'flex' } }),
  );
  const providerWithTiers = assembleProviderModels({ defaultModel: 'm1' }, [
    { id: 'm1', serviceTiers: [{ id: 'fast', name: 'Fast' }], defaultServiceTier: 'fast' },
  ]);
  assert.equal(providerWithTiers.controls?.serviceTier, true);
  assert.equal(providerWithTiers.models[0]?.defaultServiceTier, 'fast');
  const providerWithoutTiers = assembleProviderModels({ defaultModel: 'm2' }, [{ id: 'm2' }]);
  assert.equal(providerWithoutTiers.controls?.serviceTier, undefined);
  assert.equal(providerWithoutTiers.models[0]?.serviceTiers, undefined);
  assert.deepEqual(buildCliReplySettings({ model: 'gpt-5.4', serviceTier: 'fast' }), {
    model: 'gpt-5.4',
    serviceTier: 'fast',
  });
  assert.equal(buildCliReplySettings({}), undefined);
});

test('PierService rejects serviceTier immediately on native-managed adapter without replyModels/createModels', async () => {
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

  await assert.rejects(
    () => service.prepareSend(sid, 'hi', undefined, { serviceTier: 'fast' }),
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

test('P1-A: empty model catalog with controls.serviceTier=true rejects explicit serviceTier (409) across Create/Send/Queue/Fork with 0 writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-empty-catalog-tier-'));
  let app: ReturnType<typeof buildServer> | undefined;
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  let createCalls = 0;
  let sendCalls = 0;
  let forkCalls = 0;
  const emptyCatalog: ReplyModels = {
    controls: { model: true, effort: false, serviceTier: true },
    models: [],
  };
  const adapter: Adapter = {
    agent: 'emptycat',
    list: async () => [
      { nativeId: 'e1', title: 'EmptyCat', cwd: dir, updatedAt: '2026-12-29T00:00:00.000Z' },
    ],
    lookup: async (nativeId) => ({
      nativeId,
      title: 'EmptyCat',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:00.000Z',
    }),
    read: async (nativeId) => ({
      session: {
        nativeId,
        title: 'EmptyCat',
        cwd: dir,
        updatedAt: '2026-12-29T00:00:00.000Z',
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' },
      messages: [],
      canConfigureReply: true,
      canFork: true,
    }),
    createModels: async () => emptyCatalog,
    replyModels: async () => emptyCatalog,
    create: async () => {
      createCalls++;
      return { nativeId: 'e-created' };
    },
    send: async (nativeId) => {
      sendCalls++;
      return { nativeId };
    },
    fork: async () => {
      forkCalls++;
      return { nativeId: 'e-forked' };
    },
  };

  const service = new PierService([{ source: 'ec', adapter }], () => true);
  const journal = new SendJournal(join(dir, 'state'));
  app = buildServer({ service, journal });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const client = new PierClient({ baseUrl: `http://127.0.0.1:${port}`, token: journal.token });
  const sid = runtimeSourcePrefix('emptycat', 'ec') + '.e1';

  const is409TierInvalid = (err: unknown) => {
    const e = err as { status?: number; code?: string };
    return e.status === 409 && e.code === 'reply_settings_invalid';
  };

  await assert.rejects(
    () =>
      client.create('emptycat', dir, 'create empty', randomUUID(), {
        settings: { serviceTier: 'unknown' },
      }),
    is409TierInvalid,
  );
  await assert.rejects(
    () => client.send(sid, 'send empty', randomUUID(), { settings: { serviceTier: 'unknown' } }),
    is409TierInvalid,
  );
  await assert.rejects(
    () =>
      client.send(sid, 'queue empty', randomUUID(), {
        delivery: { mode: 'queue' },
        settings: { serviceTier: 'unknown' },
      }),
    is409TierInvalid,
  );
  await assert.rejects(
    () =>
      client.fork(sid, randomUUID(), {
        text: 'fork empty',
        settings: { serviceTier: 'unknown' },
      }),
    is409TierInvalid,
  );

  assert.equal(createCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(forkCalls, 0);
});
