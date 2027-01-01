import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type CreateCatalogSnapshot,
  type NativeSession,
  type ProviderExtensionRecommendationGroup,
} from '../packages/core/src/index.ts';
import type { PluginPrincipal } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

function makeCodexAdapter(): Adapter {
  const sessions = new Map<string, NativeSession>();
  return {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return { session: found, messages: [], access: { mode: 'reply' } };
    },
    async create() {
      throw new PierError('unsupported', 'Not used', 501);
    },
    async send() {
      throw new PierError('unsupported', 'Not used', 501);
    },
  };
}

test('ProviderStore aggregates quickConfig recipes, enforces quota timeout & fail-open, isolates principal, and cleans up on dynamic unregister', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-qc-'));
  try {
    const store = new ProviderStore(dir, {});

    // 1. Static extension with valid + malformed recipes and principal-scoped quota summary
    const observedPrincipals: Array<string | undefined> = [];
    store.registerExtension('ext-alpha', {
      providers: [
        {
          id: 'alpha-gw',
          label: 'Alpha Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://alpha.example.test/v1',
        },
      ],
      quickConfig: {
        label: { zh: 'Alpha 通道', en: 'Alpha Channel' },
        settingsPluginId: 'alpha-plugin',
        settingsViewId: 'alpha-plugin:settings',
        recommendedRecipes: [
          {
            id: 'r-second',
            name: { zh: '全走 Alpha', en: 'Full Alpha' },
            order: 20,
            lead: { agent: 'codex', provider: 'alpha-gw', modelTier: 'flagship' },
            worker: { agent: 'codex', provider: 'alpha-gw', modelTier: 'balanced' },
          },
          {
            id: 'r-first',
            name: { zh: '原生主控 + Alpha 干活', en: 'Native Lead + Alpha Worker' },
            description: { zh: '混合搭配', en: 'Hybrid setup' },
            order: 10,
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex', provider: 'alpha-gw', model: 'alpha-coder', effort: 'high' },
          },
          // Duplicate id should be dropped
          {
            id: 'r-first',
            name: 'Duplicate',
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex' },
          },
          // Malformed (empty id / empty slot) should be filtered safely
          {
            id: '   ',
            name: 'Blank ID',
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex' },
          },
          {
            id: 'r-empty-slot',
            name: 'Empty Slot',
            lead: {},
            worker: { agent: 'codex' },
          },
        ],
        async readQuotaSummary(ctx) {
          observedPrincipals.push(ctx?.principal?.id);
          return {
            label: {
              zh: `用户 ${ctx?.principal?.id ?? 'default'} 余量 88%`,
              en: `User ${ctx?.principal?.id ?? 'default'} 88% left`,
            },
            tone: 'normal',
            resetsAt: '2027-02-01T00:00:00Z',
            detailUrl: 'https://alpha.example.test/billing',
          };
        },
      },
    });

    // 2. Dynamic extension whose readQuotaSummary throws synchronously — must fail open
    const unregisterThrowing = store.registerDynamicExtension('plugin-throwing', {
      id: 'dyn',
      providers: [
        {
          id: 'throw-gw',
          label: 'Throwing Gateway',
          wireApi: 'anthropic-messages',
          baseUrl: 'https://throw.example.test/v1',
        },
      ],
      quickConfig: {
        label: 'Throwing Ext',
        recommendedRecipes: [
          {
            id: 'throw-recipe',
            name: 'Throw Recipe',
            lead: { agent: 'claude', provider: 'throw-gw' },
            worker: { agent: 'claude', provider: 'throw-gw' },
          },
        ],
        readQuotaSummary() {
          throw new Error('quota backend offline');
        },
      },
    });

    // 3. Dynamic extension whose readQuotaSummary hangs forever — must time out fail-open
    const unregisterSlow = store.registerDynamicExtension('plugin-slow', {
      providers: [
        {
          id: 'slow-gw',
          label: 'Slow Gateway',
          wireApi: 'openai-chat',
          baseUrl: 'https://slow.example.test/v1',
        },
      ],
      quickConfig: {
        label: 'Slow Ext',
        readQuotaSummary() {
          return new Promise(() => {
            // intentionally never resolves
          });
        },
      },
    });

    const principalA: PluginPrincipal = { id: 'tenant-alice', role: 'user' };
    const principalB: PluginPrincipal = { id: 'tenant-bob', role: 'user' };

    const started = Date.now();
    const groupsA = await store.listExtensionRecommendations({
      principal: principalA,
      timeoutMs: 80,
    });
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 1_000, `expected bounded timeout, took ${elapsedMs}ms`);
    assert.equal(groupsA.length, 3);

    const alpha = groupsA[0]!;
    assert.equal(alpha.extensionId, 'ext-alpha');
    assert.deepEqual(alpha.providerIds, ['alpha-gw']);
    assert.equal(alpha.settingsPluginId, 'alpha-plugin');
    assert.equal(alpha.settingsViewId, 'alpha-plugin:settings');
    assert.deepEqual(
      alpha.recommendedRecipes.map((r) => r.id),
      ['r-first', 'r-second'],
    );
    assert.deepEqual(alpha.quotaSummary, {
      label: { zh: '用户 tenant-alice 余量 88%', en: 'User tenant-alice 88% left' },
      tone: 'normal',
      resetsAt: '2027-02-01T00:00:00Z',
      detailUrl: 'https://alpha.example.test/billing',
    });

    // Throwing extension still returns its metadata/recipes with quotaSummary omitted
    const throwing = groupsA[1]!;
    assert.equal(throwing.extensionId, 'plugin-throwing:dyn');
    assert.deepEqual(throwing.providerIds, ['throw-gw']);
    assert.equal(throwing.recommendedRecipes.length, 1);
    assert.equal(throwing.quotaSummary, undefined);

    // Slow extension times out fail-open with quotaSummary omitted
    const slow = groupsA[2]!;
    assert.equal(slow.extensionId, 'plugin-slow');
    assert.deepEqual(slow.providerIds, ['slow-gw']);
    assert.deepEqual(slow.recommendedRecipes, []);
    assert.equal(slow.quotaSummary, undefined);

    // Principal isolation: second principal sees its own quota summary
    const groupsB = await store.listExtensionRecommendations({
      principal: principalB,
      timeoutMs: 50,
    });
    assert.deepEqual(groupsB[0]?.quotaSummary?.label, {
      zh: '用户 tenant-bob 余量 88%',
      en: 'User tenant-bob 88% left',
    });
    assert.deepEqual(observedPrincipals, ['tenant-alice', 'tenant-bob']);

    // Unregistering dynamic extensions removes both providers and quickConfig entries cleanly
    unregisterThrowing();
    unregisterSlow();
    // Idempotent second call is safe
    unregisterSlow();

    const afterUnregister = await store.listExtensionRecommendations();
    assert.deepEqual(
      afterUnregister.map((g) => g.extensionId),
      ['ext-alpha'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/create/catalog and GET /api/providers/recommendations expose extension recommendations and remain backward-compatible when empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-rec-http-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const providerStore = new ProviderStore(dir, {});
    const service = new PierService(
      [{ adapter: makeCodexAdapter(), source: 'rec-test' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    server = buildServer({ service, journal, providers: providerStore });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { Authorization: `Bearer ${journal.token}` };

    // 0 extensions registered: /api/create/catalog omits providerExtensions, /api/providers/recommendations returns []
    const emptyCatalog = (await (
      await fetch(`${base}/api/create/catalog`, { headers })
    ).json()) as CreateCatalogSnapshot;
    assert.equal(emptyCatalog.providerExtensions, undefined);

    const emptyRecs = (await (
      await fetch(`${base}/api/providers/recommendations`, { headers })
    ).json()) as { extensions: ProviderExtensionRecommendationGroup[] };
    assert.deepEqual(emptyRecs, { extensions: [] });

    // Register dynamic extension with quickConfig + reject unsafe javascript: detailUrl
    const unregister = providerStore.registerDynamicExtension('demo-channel', {
      providers: [
        {
          id: 'demo-gw',
          label: 'Demo Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://demo.example.test/v1',
        },
      ],
      quickConfig: {
        label: { zh: '示例通道', en: 'Demo Channel' },
        settingsPluginId: 'demo-channel',
        recommendedRecipes: [
          {
            id: 'demo-hybrid',
            name: { zh: '原生 + 示例', en: 'Native + Demo' },
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex', provider: 'demo-gw', modelTier: 'flagship' },
          },
        ],
        readQuotaSummary: () => ({
          label: '92% left',
          tone: 'warning',
          detailUrl: 'javascript:alert(1)',
        }),
      },
    });

    const populatedCatalog = (await (
      await fetch(`${base}/api/create/catalog`, { headers })
    ).json()) as CreateCatalogSnapshot;
    assert.equal(populatedCatalog.providerExtensions?.length, 1);
    assert.equal(populatedCatalog.providerExtensions?.[0]?.extensionId, 'demo-channel');
    assert.equal(populatedCatalog.providerExtensions?.[0]?.quotaSummary?.label, '92% left');
    assert.equal(populatedCatalog.providerExtensions?.[0]?.quotaSummary?.detailUrl, undefined);

    const populatedRecs = (await (
      await fetch(`${base}/api/providers/recommendations`, { headers })
    ).json()) as { extensions: ProviderExtensionRecommendationGroup[] };
    assert.deepEqual(populatedRecs.extensions, populatedCatalog.providerExtensions);

    unregister();
    const cleanedRecs = (await (
      await fetch(`${base}/api/providers/recommendations`, { headers })
    ).json()) as { extensions: ProviderExtensionRecommendationGroup[] };
    assert.deepEqual(cleanedRecs, { extensions: [] });
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
