import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  ModelCatalogCache,
  modelCatalogNoEffortFreshMs,
  modelCatalogNoEffortMaxAgeMs,
} from '../apps/daemon/src/model-catalog-cache.ts';
import { loadProviderExtensions } from '../apps/daemon/src/provider-extensions.ts';
import {
  parseDiscoveredProviderModels,
  providerCatalogScope,
} from '../apps/daemon/src/provider-models.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test('normalizeReplyEffortId and normalizeReplyEfforts support all mainstream tiers in canonical ascending order', () => {
  const mainstream = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  for (const tier of mainstream) {
    assert.equal(normalizeReplyEffortId(tier), tier);
    assert.equal(normalizeReplyEffortId(`  ${tier.toUpperCase()}  `), tier);
  }
  assert.equal(normalizeReplyEffortId('XHigh'), 'xhigh');
  assert.equal(normalizeReplyEffortId('CustomTier'), 'CustomTier');

  const sorted = normalizeReplyEfforts([
    { id: 'max', description: 'Maximum' },
    { id: 'low', description: '' },
    { id: 'custom-b', description: 'Custom B' },
    { id: 'NONE', description: 'Off' },
    { id: 'high', description: 'High' },
    { id: 'xhigh', description: 'Extra high' },
    { id: 'minimal', description: 'Minimal' },
    { id: 'low', description: 'Low filled' },
    { id: 'medium', description: 'Balanced' },
    { id: 'custom-a', description: 'Custom A' },
  ]);
  assert.deepEqual(
    sorted.map((e) => e.id),
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'custom-b', 'custom-a'],
  );
  assert.equal(sorted.find((e) => e.id === 'low')?.description, 'Low filled');
});

test('parseDiscoveredProviderModels supports reasoning_efforts fallback only when capabilities.reasoning is absent (strict tri-state)', () => {
  const models = parseDiscoveredProviderModels({
    data: [
      {
        id: 'm-capabilities-unsorted',
        name: 'Capabilities Full',
        capabilities: {
          reasoning: {
            support: 'supported',
            efforts: ['max', 'low', 'none', 'xhigh', 'minimal', 'high', 'medium'],
            default_effort: 'MEDIUM',
          },
        },
      },
      {
        id: 'm-reasoning-efforts-fallback',
        name: 'Reasoning Efforts Fallback',
        reasoning_efforts: ['high', 'low', 'max', 'medium'],
        default_reasoning_effort: 'high',
      },
      {
        id: 'm-unsupported-no-leak',
        capabilities: {
          reasoning: { support: 'unsupported', efforts: ['high'] },
        },
        reasoning_efforts: ['low', 'medium', 'high'],
        supported_reasoning_levels: [{ effort: 'high', description: 'Must not leak' }],
      },
      {
        id: 'm-unverified-no-leak',
        capabilities: {
          reasoning: { support: 'unverified', efforts: ['medium'] },
        },
        reasoning_efforts: ['low', 'medium'],
      },
    ],
  });
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.deepEqual(
    byId.get('m-capabilities-unsorted')?.efforts?.map((e) => e.id),
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(byId.get('m-capabilities-unsorted')?.defaultEffort, 'medium');
  assert.deepEqual(
    byId.get('m-reasoning-efforts-fallback')?.efforts?.map((e) => e.id),
    ['low', 'medium', 'high', 'max'],
  );
  assert.equal(byId.get('m-reasoning-efforts-fallback')?.defaultEffort, 'high');
  assert.equal(byId.get('m-unsupported-no-leak')?.efforts, undefined);
  assert.equal(byId.get('m-unverified-no-leak')?.efforts, undefined);
});

test('ModelCatalogCache immediately invalidates extension catalogs on version, module mtime, config mtime, or credential change', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-ext-catalog-invalidation-'));
  const stateDir = join(root, 'state');
  const extDir = join(root, 'ext-pkg');
  await mkdir(stateDir, { recursive: true });
  await mkdir(extDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const extFile = join(extDir, 'index.mjs');
  const pkgFile = join(extDir, 'package.json');
  const configFile = join(stateDir, 'provider-extensions.json');

  // v1.0.0: extension returns models without efforts (controls.effort = false)
  await writeFile(pkgFile, JSON.stringify({ name: 'demo-ext', version: '1.0.0' }));
  await writeFile(
    extFile,
    `export default {
  protocolVersion: 1,
  id: 'demo-proxy-ext',
  label: 'Demo Proxy Ext',
  create() {
    return {
      providers: [{
        id: 'demo-proxy',
        label: 'Demo Proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19991/v1',
        defaultModel: 'claude-proxy-pro',
        listModels: async () => [{ id: 'claude-proxy-pro', name: 'Claude Proxy Pro' }],
      }],
    };
  },
};\n`,
  );
  await writeFile(
    configFile,
    JSON.stringify([{ module: extFile, id: 'demo-proxy-ext', version: '1.0.0' }]),
  );

  // Daemon instance #1 populates persisted ModelCatalogCache with effort=false
  const store1 = new ProviderStore(stateDir, {});
  await loadProviderExtensions(stateDir, {}, store1);
  const cache1 = new ModelCatalogCache(stateDir, () => {});
  const cat1 = await store1.replyModels('demo-proxy', {
    catalog: cache1.providerReader('demo-proxy'),
  });
  assert.deepEqual(cat1.controls, { model: true, effort: false });
  await cache1.close();
  await store1.close();

  // Upgrade extension to v1.1.0 (new module path so ESM import loads the upgraded version)
  const extDirV2 = join(root, 'ext-pkg-v2');
  await mkdir(extDirV2, { recursive: true });
  const extFileV2 = join(extDirV2, 'index.mjs');
  await writeFile(
    join(extDirV2, 'package.json'),
    JSON.stringify({ name: 'demo-ext', version: '1.1.0' }),
  );
  await writeFile(
    extFileV2,
    `export default {
  protocolVersion: 1,
  id: 'demo-proxy-ext',
  label: 'Demo Proxy Ext',
  create() {
    return {
      providers: [{
        id: 'demo-proxy',
        label: 'Demo Proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19991/v1',
        defaultModel: 'claude-proxy-pro',
        listModels: async () => [{
          id: 'claude-proxy-pro',
          name: 'Claude Proxy Pro',
          efforts: [
            { id: 'low', description: '' },
            { id: 'medium', description: '' },
            { id: 'high', description: '' },
            { id: 'max', description: '' },
          ],
          defaultEffort: 'high',
        }],
      }],
    };
  },
};\n`,
  );
  await writeFile(
    configFile,
    JSON.stringify([{ module: extFileV2, id: 'demo-proxy-ext', version: '1.1.0' }]),
  );

  // Daemon instance #2 restarts with the persisted model-catalog-cache.json -> MUST NOT serve stale effort=false!
  const store2 = new ProviderStore(stateDir, {});
  await loadProviderExtensions(stateDir, {}, store2);
  const cache2 = new ModelCatalogCache(stateDir, () => {});
  t.after(async () => {
    await cache2.close();
    await store2.close();
  });
  const cat2 = await store2.replyModels('demo-proxy', {
    catalog: cache2.providerReader('demo-proxy'),
  });
  assert.deepEqual(cat2.controls, { model: true, effort: true });
  assert.deepEqual(
    cat2.models[0].efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'max'],
  );

  // In-place module mtime change also changes providerCatalogScope immediately
  const scopeBefore = providerCatalogScope(
    { wireApi: 'anthropic-messages', baseUrl: 'http://127.0.0.1:19991/v1' },
    store2.file,
    {
      extensionId: 'demo-proxy-ext',
      version: '1.1.0',
      modulePath: extFileV2,
      extensionsFile: configFile,
    },
  );
  const future = new Date(Date.now() + 5000);
  await utimes(extFileV2, future, future);
  const scopeAfter = providerCatalogScope(
    { wireApi: 'anthropic-messages', baseUrl: 'http://127.0.0.1:19991/v1' },
    store2.file,
    {
      extensionId: 'demo-proxy-ext',
      version: '1.1.0',
      modulePath: extFileV2,
      extensionsFile: configFile,
    },
  );
  assert.notDeepEqual(scopeBefore, scopeAfter);

  // Credential change on an extension provider immediately invalidates cached catalog
  let token = '';
  let listCalls = 0;
  const credStore = new ProviderStore(join(root, 'cred-state'), {});
  credStore.registerExtension('cred-ext', {
    providers: [
      {
        id: 'cred-gw',
        label: 'Cred GW',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19992/v1',
        resolveCredentials: async () => (token ? { apiKey: token } : undefined),
        listModels: async () => {
          listCalls += 1;
          return token
            ? [
                {
                  id: 'reasoner',
                  name: 'Reasoner',
                  efforts: [
                    { id: 'medium', description: '' },
                    { id: 'high', description: '' },
                  ],
                  defaultEffort: 'medium',
                },
              ]
            : [{ id: 'basic', name: 'Basic' }];
        },
      },
    ],
  });
  const credCache = new ModelCatalogCache(join(root, 'cred-state'), () => {});
  t.after(() => credCache.close());
  const unauth = await credStore.replyModels('cred-gw', {
    catalog: credCache.providerReader('cred-gw'),
  });
  assert.equal(unauth.controls?.effort, false);
  token = 'live-demo-credential';
  const authed = await credStore.replyModels('cred-gw', {
    catalog: credCache.providerReader('cred-gw'),
  });
  assert.equal(authed.controls?.effort, true);
  assert.equal(listCalls, 2);
});

test('ModelCatalogCache expires effort=false after no-effort max age and never serves stale empty catalogs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-catalog-no-effort-ttl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-06-01T00:00:00.000Z');
  const cache = new ModelCatalogCache(
    dir,
    () => {},
    () => now,
  );
  t.after(() => cache.close());

  // 1. Empty models[] is never served from cache
  let emptyCalls = 0;
  const emptyKey = ['local', 'provider', 'empty-gw'];
  const firstEmpty = await cache.read(emptyKey, async () => {
    emptyCalls += 1;
    return { models: [], controls: { model: true, effort: false } };
  });
  assert.equal(firstEmpty.models.length, 0);
  const secondLoaded = await cache.read(emptyKey, async () => {
    emptyCalls += 1;
    return {
      models: [{ id: 'm1', name: 'M1', efforts: [{ id: 'high', description: '' }] }],
      controls: { model: true, effort: true },
    };
  });
  assert.equal(emptyCalls, 2);
  assert.equal(secondLoaded.controls?.effort, true);

  // 1b. Current-only reply catalog ({ models: [], current }) caches in memory for matching revision,
  // refreshes when revision changes, and is never persisted to disk as an empty snapshot
  let currentOnlyCalls = 0;
  const replyKey = ['reply', 'codexlike', 's1'];
  const rCur1 = await cache.read(
    replyKey,
    async () => {
      currentOnlyCalls += 1;
      return { models: [], current: { model: `native-${currentOnlyCalls}` } };
    },
    false,
    'rev-1',
  );
  assert.equal(rCur1.current?.model, 'native-1');
  const rCur2 = await cache.read(
    replyKey,
    async () => {
      currentOnlyCalls += 1;
      return { models: [], current: { model: `native-${currentOnlyCalls}` } };
    },
    false,
    'rev-1',
  );
  assert.equal(rCur2.current?.model, 'native-1');
  assert.equal(currentOnlyCalls, 1);
  const rCurRev2 = await cache.read(
    replyKey,
    async () => {
      currentOnlyCalls += 1;
      return { models: [], current: { model: `native-${currentOnlyCalls}` } };
    },
    false,
    'rev-2',
  );
  assert.equal(rCurRev2.current?.model, 'native-2');
  assert.equal(currentOnlyCalls, 2);

  // 2. controls.effort=false serves briefly while fresh, then synchronously refreshes after modelCatalogNoEffortMaxAgeMs (not 24h!)
  let phase = 0;
  const noEffortKey = ['local', 'provider', 'upgrading-gw'];
  const loadUpgrading = async (): Promise<ReplyModels> => {
    phase += 1;
    if (phase === 1) {
      return {
        models: [{ id: 'm1', name: 'M1', efforts: [] }],
        controls: { model: true, effort: false },
      };
    }
    return {
      models: [
        {
          id: 'm1',
          name: 'M1',
          efforts: [
            { id: 'medium', description: '' },
            { id: 'high', description: '' },
          ],
          defaultEffort: 'medium',
        },
      ],
      controls: { model: true, effort: true },
    };
  };
  const r1 = await cache.read(noEffortKey, loadUpgrading);
  assert.equal(r1.controls?.effort, false);
  // Still within no-effort fresh window -> cache hit
  now += modelCatalogNoEffortFreshMs - 1_000;
  const r2 = await cache.read(noEffortKey, loadUpgrading);
  assert.equal(r2.controls?.effort, false);
  assert.equal(phase, 1);

  // Past modelCatalogNoEffortMaxAgeMs -> synchronous refresh picks up efforts immediately!
  now += modelCatalogNoEffortMaxAgeMs;
  const r3 = await cache.read(noEffortKey, loadUpgrading);
  assert.equal(r3.controls?.effort, true);
  assert.deepEqual(
    r3.models[0].efforts.map((e) => e.id),
    ['medium', 'high'],
  );
  assert.equal(phase, 2);
});

test('Daemon create, messages, and fork preserve effort for anthropic-messages proxy and cross-runtime default gateway switch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-anthropic-proxy-effort-'));
  const cwd = join(dir, 'repo');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const providers = new ProviderStore(join(dir, 'state'), {});
  providers.registerExtension('anthropic-proxy-ext', {
    providers: [
      {
        id: 'claude-gw',
        label: 'Claude Gateway',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19995/v1',
        agents: ['claude'],
        listModels: async () => [
          {
            id: 'claude-opus-proxy',
            name: 'Claude Opus Proxy',
            efforts: [
              { id: 'low', description: '' },
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
              { id: 'max', description: '' },
            ],
            defaultEffort: 'high',
          },
          { id: 'claude-haiku-plain', name: 'Claude Haiku Plain', efforts: [] },
        ],
      },
    ],
  });
  providers.setDefaultForWireApi('anthropic-messages', 'claude-gw');

  const sessions = new Map<string, { agent: string; native: NativeSession; provider?: string }>();
  const claudeCreate: Array<ReplySettings | undefined> = [];
  const claudeSend: Array<ReplySettings | undefined> = [];
  const claudeFork: Array<ReplySettings | undefined> = [];

  const makeAdapter = (
    agent: 'codex' | 'claude',
    wireApi: 'openai-responses' | 'anthropic-messages',
  ): Adapter => ({
    agent,
    supportedWireApis: [wireApi],
    sessionProvider: (id) => sessions.get(`${agent}:${id}`)?.provider,
    async list() {
      return [...sessions.values()].filter((s) => s.agent === agent).map((s) => s.native);
    },
    async lookup(id) {
      const s = sessions.get(`${agent}:${id}`);
      if (!s) throw new Error('missing');
      return s.native;
    },
    async read(id) {
      const s = sessions.get(`${agent}:${id}`);
      if (!s) throw new Error('missing');
      return {
        session: s.native,
        messages: [{ id: 'm1', role: 'user', text: s.native.title }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: { model: agent === 'claude' ? 'claude-opus-proxy' : 'gpt-native' },
      };
    },
    async replyModels(id) {
      const p = sessions.get(`${agent}:${id}`)?.provider;
      return p ? providers.replyModels(p, { currentModel: 'claude-opus-proxy' }) : { models: [] };
    },
    async create(workDir, text, _images, settings) {
      if (agent === 'claude') claudeCreate.push(settings);
      const nativeId = `${agent}-${sessions.size + 1}`;
      sessions.set(`${agent}:${nativeId}`, {
        agent,
        provider: settings?.provider,
        native: {
          nativeId,
          title: text,
          cwd: workDir,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
      });
      return { nativeId };
    },
    async send(id, _text, _images, settings) {
      if (agent === 'claude') claudeSend.push(settings);
      return { nativeId: id };
    },
    async fork(id, options) {
      if (agent === 'claude') claudeFork.push(options.settings);
      const nativeId = `${agent}-fork-${sessions.size + 1}`;
      sessions.set(`${agent}:${nativeId}`, {
        agent,
        provider: options.settings?.provider ?? sessions.get(`${agent}:${id}`)?.provider,
        native: {
          nativeId,
          title: options.text || 'forked',
          cwd,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
      });
      return { nativeId };
    },
  });

  const service = new PierService(
    [
      { adapter: makeAdapter('codex', 'openai-responses'), source: cwd, label: 'Codex' },
      { adapter: makeAdapter('claude', 'anthropic-messages'), source: cwd, label: 'Claude' },
    ],
    () => true,
  );
  const journal = new SendJournal(join(dir, 'state'));
  const app = buildServer({ service, journal, providers });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${journal.token}` };

  // 1. Create Claude session on anthropic-messages proxy (no defaultModel configured) with effort='max'
  const c1 = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers,
    payload: {
      agent: 'claude',
      cwd,
      text: 'start claude proxy',
      requestId: randomUUID(),
      settings: { provider: 'claude-gw', model: 'claude-opus-proxy', effort: 'max' },
    },
  });
  assert.equal(c1.statusCode, 200);
  assert.equal(claudeCreate[0]?.effort, 'max');
  const claudeSessionId = c1.json().sessionId as string;

  // 2. Follow-up message on anthropic-messages proxy keeps 'high' and strips on non-reasoning model
  const m1 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(claudeSessionId)}/messages`,
    headers,
    payload: {
      text: 'think deeply',
      requestId: randomUUID(),
      settings: { model: 'claude-opus-proxy', effort: 'high' },
    },
  });
  assert.equal(m1.statusCode, 200);
  assert.equal(claudeSend[0]?.effort, 'high');

  const m2 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(claudeSessionId)}/messages`,
    headers,
    payload: {
      text: 'plain haiku',
      requestId: randomUUID(),
      settings: { model: 'claude-haiku-plain', effort: 'high' },
    },
  });
  assert.equal(m2.statusCode, 200);
  assert.equal(claudeSend[1]?.effort, undefined);

  // 3. Same-runtime fork on anthropic-messages proxy preserves effort='max'
  const f1 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(claudeSessionId)}/fork`,
    headers,
    payload: {
      text: 'fork max',
      requestId: randomUUID(),
      settings: { provider: 'claude-gw', model: 'claude-opus-proxy', effort: 'max' },
    },
  });
  assert.equal(f1.statusCode, 200);
  assert.equal(claudeFork[0]?.effort, 'max');

  // 4. Cross-runtime switch from native codex session -> claude (default anthropic-messages gateway, no explicit provider)
  const codexSeed = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers,
    payload: {
      agent: 'codex',
      cwd,
      text: 'codex seed',
      requestId: randomUUID(),
    },
  });
  assert.equal(codexSeed.statusCode, 200);
  const codexId = codexSeed.json().sessionId as string;

  const crossSwitch = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(codexId)}/fork`,
    headers,
    payload: {
      agent: 'claude',
      text: 'switch to claude default gw',
      requestId: randomUUID(),
      settings: { model: 'claude-opus-proxy', effort: 'max' },
    },
  });
  assert.equal(crossSwitch.statusCode, 200);
  assert.equal(claudeCreate.at(-1)?.provider, 'claude-gw');
  assert.equal(claudeCreate.at(-1)?.effort, 'max');
});
