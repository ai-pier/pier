import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeEffortKinds,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  type Adapter,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  assembleProviderModels,
  parseDiscoveredProviderModels,
  sanitizeProxyReplySettings,
} from '../apps/daemon/src/provider-models.ts';
import { FencedProviderModelCache } from '../apps/daemon/src/provider-model-cache.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { catalogDigest } from '../apps/daemon/src/routing/catalog-loader.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  resolveCatalogEffortState,
  resolveEffortForModelChange,
  resolveValidatedForkEffort,
  sanitizeModelSettingsForCatalog,
} from '../apps/web/src/execution-labels.ts';
import { resolveCreationExecutionOptions } from '../apps/web/src/new-session-draft.ts';

test('normalizeReplyEffortId / normalizeReplyEfforts / normalizeEffortKinds sanitize and deduplicate', () => {
  assert.equal(normalizeReplyEffortId('  high  '), 'high');
  assert.equal(normalizeReplyEffortId('xhigh'), 'xhigh');
  assert.equal(normalizeReplyEffortId(''), undefined);
  assert.equal(normalizeReplyEffortId('--flag'), undefined);
  assert.equal(normalizeReplyEffortId('bad space'), undefined);
  assert.equal(normalizeReplyEffortId('a'.repeat(33)), undefined);

  const efforts = normalizeReplyEfforts([
    { id: ' low ', description: ' Fast ' },
    { id: 'low', description: 'Duplicate' },
    { id: '--bad', description: 'Ignored' },
    { id: 'xhigh', description: 'Deep' },
  ]);
  assert.deepEqual(efforts, [
    { id: 'low', description: 'Fast' },
    { id: 'xhigh', description: 'Deep' },
  ]);

  assert.deepEqual(
    normalizeEffortKinds(
      { low: 'standard', xhigh: 'persistent', missing: 'standard', bad: 'unknown' },
      efforts,
    ),
    { low: 'standard', xhigh: 'persistent' },
  );
});

test('assembleProviderModels enables controls.effort only when upstream models expose valid efforts', () => {
  const withEfforts = assembleProviderModels(
    { defaultModel: 'reasoner' },
    [
      {
        id: 'reasoner',
        name: 'Reasoner',
        efforts: [
          { id: 'low', description: '' },
          { id: 'medium', description: '' },
          { id: 'high', description: '' },
        ],
        defaultEffort: 'medium',
        effortKinds: { low: 'standard', medium: 'standard', high: 'standard' },
      },
      { id: 'plain', name: 'Plain', efforts: [] },
    ],
    'reasoner',
    'high',
  );
  assert.deepEqual(withEfforts.controls, { model: true, effort: true });
  assert.deepEqual(withEfforts.current, { model: 'reasoner', effort: 'high' });
  assert.equal(withEfforts.models[0].defaultEffort, 'medium');
  assert.deepEqual(withEfforts.models[1].efforts, []);

  // Invalid currentEffort or effort on non-reasoning model is dropped from current
  const onPlain = assembleProviderModels(
    { defaultModel: 'reasoner' },
    withEfforts.models,
    'plain',
    'high',
  );
  assert.deepEqual(onPlain.current, { model: 'plain' });

  // Generic proxy without efforts keeps controls.effort = false
  const legacy = assembleProviderModels(
    { defaultModel: 'plain' },
    [{ id: 'plain', name: 'Plain' }],
    'plain',
    'high',
  );
  assert.deepEqual(legacy.controls, { model: true, effort: false });
  assert.deepEqual(legacy.current, { model: 'plain' });

  // sanitizeProxyReplySettings keeps supported effort and clears unsupported effort
  assert.deepEqual(
    sanitizeProxyReplySettings(withEfforts, {
      provider: 'gw',
      model: 'reasoner',
      effort: 'high',
    }),
    { provider: 'gw', model: 'reasoner', effort: 'high' },
  );
  assert.deepEqual(
    sanitizeProxyReplySettings(withEfforts, {
      provider: 'gw',
      model: 'plain',
      effort: 'high',
    }),
    { provider: 'gw', model: 'plain' },
  );
  assert.equal(sanitizeProxyReplySettings(withEfforts, { effort: 'high' }, 'plain'), undefined);
});

test('ProviderStore preserves extension listModels efforts even after probe() and daemon create/send/fork sanitize proxy effort', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-proxy-effort-daemon-'));
  const cwd = join(dir, 'repo');
  await mkdir(cwd, { recursive: true });
  let app: ReturnType<typeof buildServer> | undefined;
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const providers = new ProviderStore(join(dir, 'state'), {});
  providers.registerExtension('test-ext', {
    providers: [
      {
        id: 'reasoning-gw',
        label: 'Reasoning Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'proxy-reasoner',
        agents: ['codex'],
        listModels: async () => [
          {
            id: 'proxy-reasoner',
            name: 'Proxy Reasoner',
            efforts: [
              { id: 'low', description: '' },
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
              { id: 'xhigh', description: '' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'proxy-plain',
            name: 'Proxy Plain',
            efforts: [],
          },
        ],
        probe: async () => ({
          ok: true,
          latencyMs: 5,
          models: ['proxy-reasoner', 'proxy-plain'],
        }),
      },
    ],
  });

  // Calling probe() MUST NOT clobber rich listModels efforts in modelCache
  const probeRes = await providers.probe('reasoning-gw');
  assert.equal(probeRes.ok, true);
  const directModels = await providers.replyModels('reasoning-gw');
  assert.deepEqual(directModels.controls, { model: true, effort: true });
  assert.deepEqual(
    directModels.models.find((m) => m.id === 'proxy-reasoner')?.efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );

  const sessions = new Map<string, NativeSession>();
  const boundProviders = new Map<string, string>();
  const createSettings: Array<ReplySettings | undefined> = [];
  const sendSettings: Array<ReplySettings | undefined> = [];
  const forkSettings: Array<ReplySettings | undefined> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    sessionProvider: (id) => boundProviders.get(id),
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      return s;
    },
    async read(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      return {
        session: s,
        messages: [{ id: 'm1', role: 'user', text: s.title }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: { model: 'proxy-reasoner' },
      };
    },
    async replyModels(id) {
      const p = boundProviders.get(id);
      return p ? providers.replyModels(p, { currentModel: 'proxy-reasoner' }) : { models: [] };
    },
    async create(workDir, text, _images, settings) {
      createSettings.push(settings);
      const nativeId = `sess-${createSettings.length}`;
      if (settings?.provider) boundProviders.set(nativeId, settings.provider);
      sessions.set(nativeId, {
        nativeId,
        title: text,
        cwd: workDir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(id, _text, _images, settings) {
      sendSettings.push(settings);
      return { nativeId: id };
    },
    async fork(id, options) {
      forkSettings.push(options.settings);
      const forkedId = `fork-${forkSettings.length}`;
      const p = options.settings?.provider ?? boundProviders.get(id);
      if (p) boundProviders.set(forkedId, p);
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: options.text || 'forked',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: forkedId };
    },
  };

  const service = new PierService([{ adapter, source: cwd, label: 'Codex' }], () => true);
  const journal = new SendJournal(join(dir, 'state'));
  app = buildServer({ service, journal, providers });
  const authHeaders = { authorization: `Bearer ${journal.token}` };

  // GET /api/providers/:id/models returns controls.effort=true and efforts
  const catalogRes = await app.inject({
    method: 'GET',
    url: '/api/providers/reasoning-gw/models',
    headers: authHeaders,
  });
  assert.equal(catalogRes.statusCode, 200);
  const catalogJson = catalogRes.json();
  assert.deepEqual(catalogJson.controls, { model: true, effort: true });
  assert.equal(catalogJson.models[0].defaultEffort, 'medium');

  // 1. POST /api/sessions with supported effort -> preserved
  const c1 = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: authHeaders,
    payload: {
      agent: 'codex',
      cwd,
      text: 'hi',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', model: 'proxy-reasoner', effort: 'high' },
    },
  });
  assert.equal(c1.statusCode, 200);
  assert.equal(createSettings[0]?.effort, 'high');
  const sessionId = c1.json().sessionId as string;

  // 2. POST /api/sessions with effort on non-reasoning model -> cleared
  const c2 = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: authHeaders,
    payload: {
      agent: 'codex',
      cwd,
      text: 'hi plain',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', model: 'proxy-plain', effort: 'high' },
    },
  });
  assert.equal(c2.statusCode, 200);
  assert.equal(createSettings[1]?.model, 'proxy-plain');
  assert.equal(createSettings[1]?.effort, undefined);

  // 3. POST /api/sessions/:id/messages keeps valid effort and clears invalid effort when switching to plain model
  const m1 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    headers: authHeaders,
    payload: {
      text: 'follow up xhigh',
      requestId: randomUUID(),
      settings: { model: 'proxy-reasoner', effort: 'xhigh' },
    },
  });
  assert.equal(m1.statusCode, 200);
  assert.equal(sendSettings[0]?.effort, 'xhigh');

  const m2 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    headers: authHeaders,
    payload: {
      text: 'switch plain',
      requestId: randomUUID(),
      settings: { model: 'proxy-plain', effort: 'xhigh' },
    },
  });
  assert.equal(m2.statusCode, 200);
  assert.equal(sendSettings[1]?.model, 'proxy-plain');
  assert.equal(sendSettings[1]?.effort, undefined);

  // 4. POST /api/sessions/:id/fork keeps valid effort and clears invalid effort
  const f1 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
    headers: authHeaders,
    payload: {
      text: 'fork high',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', model: 'proxy-reasoner', effort: 'low' },
    },
  });
  assert.equal(f1.statusCode, 200);
  assert.equal(forkSettings[0]?.effort, 'low');

  const f2 = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
    headers: authHeaders,
    payload: {
      text: 'fork plain',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', model: 'proxy-plain', effort: 'low' },
    },
  });
  assert.equal(f2.statusCode, 409);
  assert.equal(f2.json().error?.code, 'reply_settings_invalid');
  assert.equal(forkSettings.length, 1);

  const f2Inherited = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
    headers: authHeaders,
    payload: {
      text: 'fork plain inherited',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', model: 'proxy-plain' },
    },
  });
  assert.equal(f2Inherited.statusCode, 200);
  assert.equal(forkSettings[1]?.model, 'proxy-plain');
  assert.equal(forkSettings[1]?.effort, undefined);

  // 5. P1-2: Cross-provider fork (native session with non-reasoning model -> reasoning-gw WITHOUT explicit model)
  // MUST validate against reasoning-gw's defaultModel ('proxy-reasoner'), NOT source's 'native-plain'!
  const nativeSession = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: authHeaders,
    payload: {
      agent: 'codex',
      cwd,
      text: 'native seed',
      requestId: randomUUID(),
      settings: { provider: 'native' },
    },
  });
  assert.equal(nativeSession.statusCode, 200);
  const nativeSessionId = nativeSession.json().sessionId as string;
  // Override adapter.read so nativeSession reports replySelection.model = 'native-plain'
  const origRead = adapter.read.bind(adapter);
  let failReadId: string | undefined;
  adapter.read = async (id) => {
    if (id === failReadId) throw new Error('simulated transient read error');
    const res = await origRead(id);
    if (id === nativeSessionId.split('.').at(-1)) {
      return { ...res, replySelection: { model: 'native-plain' } };
    }
    return res;
  };
  const crossFork = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(nativeSessionId)}/fork`,
    headers: authHeaders,
    payload: {
      text: 'cross-provider default model fork',
      requestId: randomUUID(),
      settings: { provider: 'reasoning-gw', effort: 'high' },
    },
  });
  assert.equal(crossFork.statusCode, 200);
  assert.equal(forkSettings.at(-1)?.provider, 'reasoning-gw');
  assert.equal(forkSettings.at(-1)?.effort, 'high');

  // 6. P2-3: When session read fails on send, fail closed (strip unverified effort, never silently pass through)
  failReadId = sessionId.split('.').at(-1);
  const mFailRead = await app.inject({
    method: 'POST',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    headers: authHeaders,
    payload: {
      text: 'send when read fails',
      requestId: randomUUID(),
      settings: { model: 'proxy-reasoner', effort: 'high' },
    },
  });
  failReadId = undefined;
  assert.equal(mFailRead.statusCode, 200);
  assert.equal(sendSettings.at(-1)?.effort, undefined);
});

test('P2-2: FencedProviderModelCache and ProviderStore fence slow earlier fetches against newer refreshes', async (t) => {
  // Pure cache generation fencing unit check
  const cache = new FencedProviderModelCache<{ id: string }>();
  const gen1 = cache.begin('gw');
  const gen2 = cache.begin('gw');
  const c2 = cache.commit('gw', gen2, 'fp', [{ id: 'new-model' }], 2000);
  assert.equal(c2.committed, true);
  const c1 = cache.commit('gw', gen1, 'fp', [{ id: 'stale-model' }], 5000);
  assert.equal(c1.committed, false);
  assert.deepEqual(c1.models, [{ id: 'new-model' }]);
  assert.deepEqual(cache.getFresh('gw', 'fp', 60_000, 3000), [{ id: 'new-model' }]);
  // TTL must NOT have been extended to t=5000 by the stale gen1 commit
  assert.equal(cache.getFresh('gw', 'fp', 2000, 4100), undefined);

  // ProviderStore concurrent listModels fencing integration check
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-fence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let resolveSlow!: (v: Array<{ id: string; name?: string }>) => void;
  let callCount = 0;
  const providers = new ProviderStore(join(dir, 'state'), {});
  providers.registerExtension('fence-ext', {
    providers: [
      {
        id: 'fence-gw',
        label: 'Fence GW',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'm1',
        listModels: async () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise((resolve) => {
              resolveSlow = resolve;
            });
          }
          return [
            {
              id: 'm1',
              name: 'M1',
              efforts: [{ id: 'high', description: '' }],
              defaultEffort: 'high',
            },
          ];
        },
      },
    ],
  });

  const slowPromise = providers.replyModels('fence-gw', { refresh: false });
  const fastResult = await providers.replyModels('fence-gw', { refresh: true });
  assert.equal(fastResult.controls?.effort, true);
  resolveSlow([{ id: 'm1', name: 'M1 Legacy' }]);
  const slowResult = await slowPromise;
  // Stale slow fetch must not downgrade the cached catalog
  assert.equal(slowResult.controls?.effort, true);
  const cachedAfter = await providers.replyModels('fence-gw', { refresh: false });
  assert.equal(cachedAfter.controls?.effort, true);
  assert.equal(cachedAfter.models[0].defaultEffort, 'high');
});

test('P2-2: concurrent probe() on an extension with listModels must not advance catalog generation and block refresh commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-probe-fence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let listCall = 0;
  let releaseRefresh!: () => void;
  const refreshEntered = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let finishRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });

  const providers = new ProviderStore(join(dir, 'state'), {});
  providers.registerExtension('probe-fence-ext', {
    providers: [
      {
        id: 'dual-gw',
        label: 'Dual GW',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'm1',
        listModels: async () => {
          listCall += 1;
          if (listCall === 1) {
            return [{ id: 'm1', name: 'M1 Old' }];
          }
          releaseRefresh();
          await refreshGate;
          return [
            {
              id: 'm1',
              name: 'M1 New',
              efforts: [{ id: 'high', description: '' }],
              defaultEffort: 'high',
            },
          ];
        },
        probe: async () => ({
          ok: true,
          latencyMs: 3,
          models: ['m1'],
        }),
      },
    ],
  });

  // 1. Seed initial cached catalog (no efforts)
  const initial = await providers.replyModels('dual-gw', { refresh: false });
  assert.equal(initial.controls?.effort, false);

  // 2. Start refresh: true, wait until it is in flight, then run independent probe()
  const refreshPromise = providers.replyModels('dual-gw', { refresh: true });
  await refreshEntered;
  const probeRes = await providers.probe('dual-gw');
  assert.equal(probeRes.ok, true);

  // 3. Complete refresh -> must commit to cache rather than being fenced out by probe()
  finishRefresh();
  const refreshed = await refreshPromise;
  assert.equal(refreshed.controls?.effort, true);

  const cachedAfter = await providers.replyModels('dual-gw', { refresh: false });
  assert.equal(cachedAfter.controls?.effort, true);
  assert.equal(cachedAfter.models[0].defaultEffort, 'high');
  assert.equal(listCall, 2, 'subsequent read should hit the newly committed cache');
});

test('P2-4: catalogDigest reflects changes to defaultEffort and effortKinds', () => {
  const baseChannel = {
    deviceId: 'local',
    agent: 'codex',
    provider: 'gw',
    catalog: {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'm1',
          name: 'M1',
          defaultEffort: 'medium',
          efforts: [
            { id: 'medium', description: '' },
            { id: 'high', description: '' },
          ],
          effortKinds: { medium: 'standard' as const, high: 'standard' as const },
        },
      ],
    },
  };
  const d1 = catalogDigest([baseChannel]);
  const dDefaultChanged = catalogDigest([
    {
      ...baseChannel,
      catalog: {
        ...baseChannel.catalog,
        models: [{ ...baseChannel.catalog.models[0], defaultEffort: 'high' }],
      },
    },
  ]);
  const dKindChanged = catalogDigest([
    {
      ...baseChannel,
      catalog: {
        ...baseChannel.catalog,
        models: [
          {
            ...baseChannel.catalog.models[0],
            effortKinds: { medium: 'standard' as const, high: 'persistent' as const },
          },
        ],
      },
    },
  ]);
  assert.notEqual(d1, dDefaultChanged);
  assert.notEqual(d1, dKindChanged);
  assert.notEqual(dDefaultChanged, dKindChanged);
});

test('Web effort helpers handle proxy model switching, fallback to defaultEffort, and clearing on non-reasoning models', () => {
  const fullReasoner = {
    id: 'm-full',
    name: 'Full',
    defaultEffort: 'medium',
    efforts: [
      { id: 'low', description: '' },
      { id: 'medium', description: '' },
      { id: 'high', description: '' },
      { id: 'xhigh', description: '' },
    ],
  };
  const limitedReasoner = {
    id: 'm-limited',
    name: 'Limited',
    defaultEffort: 'medium',
    efforts: [
      { id: 'low', description: '' },
      { id: 'medium', description: '' },
      { id: 'high', description: '' },
    ],
  };
  const plainModel = { id: 'm-plain', name: 'Plain', efforts: [] };

  // Matching tier preserved; out-of-range tier falls back to defaultEffort; non-reasoning clears effort
  assert.equal(resolveEffortForModelChange('high', limitedReasoner), 'high');
  assert.equal(resolveEffortForModelChange('xhigh', limitedReasoner), 'medium');
  assert.equal(resolveEffortForModelChange('high', plainModel), undefined);
  assert.equal(resolveEffortForModelChange('high', undefined), undefined);
  assert.equal(resolveEffortForModelChange(undefined, fullReasoner), undefined);

  // Catalog-driven state on proxy
  const reasoningState = resolveCatalogEffortState({
    configurable: true,
    isProxy: true,
    catalog: { controls: { model: true, effort: true } },
    selectedModel: fullReasoner,
  });
  assert.equal(reasoningState.canSelectEffort, true);
  assert.equal(reasoningState.inheritedEffort, 'medium');
  assert.equal(reasoningState.effort, 'medium');

  const plainState = resolveCatalogEffortState({
    configurable: true,
    isProxy: true,
    catalog: { controls: { model: true, effort: true } },
    selectedModel: plainModel,
    explicitEffort: 'high',
  });
  assert.equal(plainState.canSelectEffort, false);
  assert.equal(plainState.effort, undefined);

  const legacyProxyState = resolveCatalogEffortState({
    configurable: true,
    isProxy: true,
    catalog: { controls: { model: true, effort: false } },
    selectedModel: fullReasoner,
    explicitEffort: 'high',
  });
  assert.equal(legacyProxyState.canSelectEffort, false);
  assert.equal(legacyProxyState.effort, undefined);

  // P2-1: sanitizeModelSettingsForCatalog & resolveCreationExecutionOptions purge stale effort
  assert.deepEqual(
    sanitizeModelSettingsForCatalog({
      catalog: { controls: { model: true, effort: true }, models: [limitedReasoner, plainModel] },
      isProxy: true,
      selectedModel: limitedReasoner,
      value: { model: 'm-limited', effort: 'xhigh' },
    }),
    { model: 'm-limited' },
  );
  assert.equal(
    sanitizeModelSettingsForCatalog({
      catalog: { controls: { model: true, effort: true }, models: [plainModel] },
      isProxy: true,
      selectedModel: plainModel,
      value: { effort: 'high' },
    }),
    undefined,
  );
  const createdOpts = resolveCreationExecutionOptions({
    usingProxy: true,
    defaultCompatibleProvider: false,
    activeProviderId: 'gw',
    proxyModel: 'm-plain',
    catalog: { controls: { model: true, effort: true }, models: [fullReasoner, plainModel] },
    modelSettings: { effort: 'xhigh' },
    effectivePierMcp: false,
  });
  assert.deepEqual(createdOpts.effectiveSettings, { provider: 'gw', model: 'm-plain' });
});

test('P2-1: resolveValidatedForkEffort loads cold target catalog and strips stale preset effort before Fork submit', async () => {
  const coldCatalog = {
    controls: { model: true, effort: true },
    current: { model: 'm-limited' },
    models: [
      {
        id: 'm-limited',
        name: 'Limited',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: '' },
          { id: 'medium', description: '' },
          { id: 'high', description: '' },
        ],
      },
      { id: 'm-plain', name: 'Plain', efforts: [] },
    ],
  };

  let loadCount = 0;
  const loadCatalog = async () => {
    loadCount += 1;
    return coldCatalog;
  };

  // Stale effort on non-reasoning model is stripped on cold catalog load
  assert.equal(
    await resolveValidatedForkEffort({
      effort: 'xhigh',
      model: 'm-plain',
      provider: { id: 'proxy-smart', defaultModel: 'm-limited' },
      loadCatalog,
    }),
    undefined,
  );
  // Stale out-of-range effort ('xhigh') on limited reasoning model is stripped
  assert.equal(
    await resolveValidatedForkEffort({
      effort: 'xhigh',
      model: 'm-limited',
      provider: { id: 'proxy-smart', defaultModel: 'm-limited' },
      loadCatalog,
    }),
    undefined,
  );
  // Valid effort on default model (model omitted) is preserved
  assert.equal(
    await resolveValidatedForkEffort({
      effort: 'high',
      model: undefined,
      provider: { id: 'proxy-smart', defaultModel: 'm-limited' },
      loadCatalog,
    }),
    'high',
  );
  assert.equal(loadCount, 3);

  // Proxy catalog fetch failure fails closed and clears effort
  assert.equal(
    await resolveValidatedForkEffort({
      effort: 'high',
      model: 'm-limited',
      provider: { id: 'proxy-smart', defaultModel: 'm-limited' },
      loadCatalog: async () => {
        throw new Error('upstream unreachable');
      },
    }),
    undefined,
  );
});

test('parseDiscoveredProviderModels parses strict tri-state capabilities.reasoning and Codex reasoning levels', () => {
  const models = parseDiscoveredProviderModels({
    data: [
      {
        id: 'm-supported',
        name: 'Supported Model',
        capabilities: {
          reasoning: {
            support: 'supported',
            efforts: ['low', 'medium', 'high'],
            default_effort: 'medium',
          },
        },
      },
      {
        id: 'm-unsupported',
        capabilities: {
          reasoning: { support: 'unsupported', efforts: ['high'] },
        },
        supported_reasoning_levels: [{ effort: 'high', description: 'Must not leak' }],
      },
      {
        id: 'm-unverified',
        capabilities: {
          reasoning: { support: 'unverified', efforts: ['high'] },
        },
      },
      {
        id: 'm-codex-legacy',
        supported_reasoning_levels: [
          { effort: 'medium', description: 'Balanced' },
          { effort: 'xhigh', description: 'Deep' },
        ],
        default_reasoning_level: 'medium',
      },
    ],
  });
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.deepEqual(
    byId.get('m-supported')?.efforts?.map((e) => e.id),
    ['low', 'medium', 'high'],
  );
  assert.equal(byId.get('m-supported')?.defaultEffort, 'medium');
  assert.equal(byId.get('m-unsupported')?.efforts, undefined);
  assert.equal(byId.get('m-unverified')?.efforts, undefined);
  assert.deepEqual(
    byId.get('m-codex-legacy')?.efforts?.map((e) => e.id),
    ['medium', 'xhigh'],
  );
  assert.equal(byId.get('m-codex-legacy')?.defaultEffort, 'medium');
});
