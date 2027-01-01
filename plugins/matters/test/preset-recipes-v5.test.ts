import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  Adapter,
  CreateCatalogSnapshot,
  NativeSession,
  QuotaOverviewItem,
  QuotaTarget,
  ReplyModels,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { ProviderStore } from '../../../apps/daemon/src/provider-store.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import {
  LEAD_ROLES,
  WORKER_ROLES,
  expandTwoTierProfiles,
  previewPresets,
  summarizeTwoTierProfiles,
  type PresetList,
} from '../src/dispatch-presets.ts';
import { createMattersPlugin } from '../src/index.ts';
import { parseSettings } from '../src/store-logic.ts';

test('2-tier mapping expands cleanly onto 10 roles and reverse-extracts summaries with role override detection', () => {
  const lead = { agent: 'alpha-cli', provider: 'native', model: 'alpha-pro', effort: 'high' };
  const worker = { agent: 'codex', provider: 'gw-fast', model: 'coder-v2', effort: 'medium' };
  const expanded = expandTwoTierProfiles({ lead, worker });

  assert.equal(LEAD_ROLES.length, 5);
  assert.equal(WORKER_ROLES.length, 5);
  for (const role of LEAD_ROLES) {
    assert.deepEqual(expanded[role], lead);
  }
  for (const role of WORKER_ROLES) {
    assert.deepEqual(expanded[role], worker);
  }

  const cleanSummary = summarizeTwoTierProfiles(expanded);
  assert.deepEqual(cleanSummary.lead, lead);
  assert.deepEqual(cleanSummary.worker, worker);
  assert.equal(cleanSummary.hasRoleOverrides, false);

  // Fine-grained override on one role is detected without losing lead/worker summary
  const withOverride = {
    ...expanded,
    debug: { agent: 'codex', provider: 'gw-fast', model: 'coder-deep', effort: 'high' },
  };
  const overrideSummary = summarizeTwoTierProfiles(withOverride);
  assert.deepEqual(overrideSummary.lead, lead);
  assert.deepEqual(overrideSummary.worker, worker);
  assert.equal(overrideSummary.hasRoleOverrides, true);

  // Fallback representative order: plan -> architecture -> review, debug -> general
  const sparse = summarizeTwoTierProfiles({
    plan: { agent: 'claude', provider: 'native', model: 'plan-model' },
    debug: { agent: 'codex', provider: 'native', model: 'debug-model' },
  });
  assert.deepEqual(sparse.lead, { agent: 'claude', provider: 'native', model: 'plan-model' });
  assert.deepEqual(sparse.worker, { agent: 'codex', provider: 'native', model: 'debug-model' });
  assert.equal(sparse.hasRoleOverrides, true);

  // Empty map stays clean
  assert.deepEqual(summarizeTwoTierProfiles({}), { hasRoleOverrides: false });
});

test('previewPresets expands providerExtensions into ext:<extId>:<id>, detects local native lead generically, and stays backward-compatible when empty', async () => {
  const deviceId = 'dev-local';
  const catalog: CreateCatalogSnapshot = {
    deviceId,
    defaults: {},
    exhaustions: [],
    runtimes: [
      {
        id: 'codex',
        label: 'Codex',
        canCreate: true,
        supportsPierMcp: true,
        sourceBindingId: 'src-codex',
      },
      {
        id: 'native-lead',
        label: 'Native Lead CLI',
        canCreate: true,
        supportsPierMcp: true,
        sourceBindingId: 'src-native-lead',
      },
    ],
    providers: [
      {
        id: 'demo-gw',
        mode: 'proxy',
        source: 'extension',
        label: 'Demo Gateway',
        hasCredentials: true,
        modelTiers: {
          codex: {
            flagship: 'gw-pro',
            balanced: 'gw-coder',
            fast: 'gw-fast',
          },
        },
      },
    ],
    channels: [
      {
        agent: 'codex',
        agentLabel: 'Codex',
        providerId: 'native',
        providerLabel: 'Native',
        mode: 'native',
        canCreate: true,
      },
      {
        agent: 'codex',
        agentLabel: 'Codex',
        providerId: 'demo-gw',
        providerLabel: 'Demo Gateway',
        mode: 'proxy',
        canCreate: true,
        isDefaultGateway: true,
        trustDomain: 'internal',
      },
      {
        agent: 'native-lead',
        agentLabel: 'Native Lead CLI',
        providerId: 'native',
        providerLabel: 'Native',
        mode: 'native',
        canCreate: true,
        isDefaultGateway: true,
        trustDomain: 'internal',
      },
    ],
  };

  const modelsByKey: Record<string, ReplyModels> = {
    'native-lead:native': {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'lead-flagship',
          name: 'Lead Flagship',
          isDefault: true,
          acceptsImages: true,
          efforts: [{ id: 'high', description: '' }],
        },
      ],
    },
    'codex:native': {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'codex-native-default',
          name: 'Codex Native',
          isDefault: true,
          acceptsImages: true,
          efforts: [{ id: 'high', description: '' }],
        },
      ],
    },
    'codex:demo-gw': {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'gw-pro',
          name: 'GW Pro',
          acceptsImages: true,
          efforts: [{ id: 'high', description: '' }],
        },
        {
          id: 'gw-coder',
          name: 'GW Coder',
          isDefault: true,
          acceptsImages: true,
          efforts: [{ id: 'medium', description: '' }],
        },
        {
          id: 'gw-fast',
          name: 'GW Fast',
          acceptsImages: true,
          efforts: [{ id: 'low', description: '' }],
        },
      ],
    },
  };

  const overviews: QuotaOverviewItem[] = [];
  const host = {
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    listDevices: async () => [{ id: deviceId, local: true }],
    readQuotaOverview: async () => overviews,
    requestAs: async (_subject: unknown, req: { url: string }) => {
      if (req.url.startsWith('/api/create/catalog')) return catalog;
      const url = new URL(req.url, 'http://localhost');
      const agent = decodeURIComponent(url.pathname.split('/')[3]!);
      const provider = url.searchParams.get('provider')!;
      return modelsByKey[`${agent}:${provider}`] ?? { models: [] };
    },
  } as unknown as PierPluginServerHost;

  // 1. Without providerExtensions: recommendedGroups is empty and official presets remain compatible
  const emptyList = await previewPresets(host, {}, parseSettings(), { custom: [] }, {}, true);
  assert.deepEqual(emptyList.recommendedGroups, []);
  assert.ok(emptyList.presets.some((p) => p.id === 'official:single' && p.status === 'ready'));
  assert.deepEqual(emptyList.currentSummary, { hasRoleOverrides: false });

  // 2. With providerExtensions: expands ext:<extId>:<recipe.id> and auto-detects pure-native lead
  catalog.providerExtensions = [
    {
      extensionId: 'demo-ext',
      label: { zh: '演示通道', en: 'Demo Channel' },
      providerIds: ['demo-gw'],
      settingsPluginId: 'demo-plugin',
      settingsViewId: 'demo-plugin:panel',
      quotaSummary: {
        label: { zh: '剩 $1,200', en: '$1,200 left' },
        tone: 'normal',
      },
      recommendedRecipes: [
        {
          id: 'hybrid',
          name: { zh: '原生主控 + 演示干活', en: 'Native Lead + Demo Worker' },
          order: 1,
          lead: { useLocalNativeLead: true },
          worker: { agent: 'codex', provider: 'demo-gw', modelTier: 'balanced', effort: 'medium' },
        },
        {
          id: 'full-gw',
          name: { zh: '全走演示通道', en: 'Full Demo Channel' },
          order: 2,
          lead: { agent: 'codex', provider: 'demo-gw', modelTier: 'flagship', effort: 'high' },
          worker: { agent: 'codex', provider: 'demo-gw', modelTier: 'fast', effort: 'low' },
        },
      ],
    },
  ];

  const list = await previewPresets(host, {}, parseSettings(), { custom: [] }, {}, true);
  assert.equal(list.recommendedGroups?.length, 1);
  const group = list.recommendedGroups![0]!;
  assert.equal(group.extensionId, 'demo-ext');
  assert.equal(group.settingsPluginId, 'demo-plugin');
  assert.equal(group.quotaSummary?.tone, 'normal');
  assert.deepEqual(
    group.presets.map((p) => p.id),
    ['ext:demo-ext:hybrid', 'ext:demo-ext:full-gw'],
  );

  const hybrid = group.presets[0]!;
  assert.equal(hybrid.status, 'ready');
  assert.equal(hybrid.source, 'recommended');
  assert.equal(hybrid.trustDomain, 'internal');
  assert.deepEqual(hybrid.lead, {
    agent: 'native-lead',
    provider: 'native',
    model: 'lead-flagship',
  });
  assert.deepEqual(hybrid.worker, {
    agent: 'codex',
    provider: 'demo-gw',
    model: 'gw-coder',
    effort: 'medium',
  });
  assert.equal(hybrid.hasRoleOverrides, false);

  const fullGw = group.presets[1]!;
  assert.equal(fullGw.status, 'ready');
  assert.deepEqual(fullGw.lead, {
    agent: 'codex',
    provider: 'demo-gw',
    model: 'gw-pro',
    effort: 'high',
  });

  // 3. When the top native runtime is exhausted, useLocalNativeLead skips it and picks healthy codex native
  const exhaustedTarget: QuotaTarget = {
    deviceId,
    sourceBindingId: 'src-native-lead',
    accountGeneration: '1',
    quotaScopeId: 'scope-lead',
    owner: { kind: 'runtime', agent: 'native-lead' },
  };
  const observedAt = new Date().toISOString();
  overviews.push({
    deviceId,
    status: 'ready',
    views: [
      {
        target: exhaustedTarget,
        freshness: 'fresh',
        connectivity: 'online',
        current: {
          kind: 'available',
          snapshot: {
            version: 1,
            target: exhaustedTarget,
            label: 'native-lead',
            observedAt,
            completeness: 'complete',
            windows: [
              {
                id: 'all',
                label: 'All',
                modelMatch: { kind: 'all' },
                observedAt,
                source: 'active',
                metric: { kind: 'percent', usedPercent: 100, remainingPercent: 0 },
              },
            ],
          },
        },
      },
    ],
  });

  const fallbackHybrid = (
    await previewPresets(host, {}, parseSettings(), { custom: [] }, { id: 'ext:demo-ext:hybrid' })
  ).presets[0]!;
  assert.equal(fallbackHybrid.status, 'ready');
  assert.deepEqual(fallbackHybrid.lead, {
    agent: 'codex',
    provider: 'native',
    model: 'codex-native-default',
  });

  // 4. When NO healthy native runtime exists at all, mark blocking issue gracefully without crashing
  catalog.channels = catalog.channels.filter((c) => c.mode !== 'native');
  const unavailableHybrid = (
    await previewPresets(host, {}, parseSettings(), { custom: [] }, { id: 'ext:demo-ext:hybrid' })
  ).presets[0]!;
  assert.equal(unavailableHybrid.status, 'partial');
  assert.ok(
    unavailableHybrid.issues.some(
      (i) => i.blocking && i.role === 'coordinator' && i.message.includes('本机原生主力'),
    ),
  );
});

test('HTTP apply and undo work end-to-end for ext:<extId>:<id> recommended recipes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-v5-http-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const sessions = new Map<string, NativeSession>();
    const makeAdapter = (agent: string, models: ReplyModels): Adapter => ({
      agent,
      supportsPierMcp: true,
      supportedWireApis: ['openai-responses'],
      async list() {
        return [...sessions.values()];
      },
      async lookup() {
        throw new Error('not used');
      },
      async read() {
        throw new Error('not used');
      },
      async create() {
        throw new Error('not used');
      },
      async send() {
        throw new Error('not used');
      },
      async createModels() {
        return models;
      },
    });

    const providerStore = new ProviderStore(dir, {});
    providerStore.registerDynamicExtension('demo-channel', {
      providers: [
        {
          id: 'demo-gw',
          label: 'Demo Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://demo.example.test/v1',
          defaultModel: 'demo-coder',
          models: ['demo-pro', 'demo-coder'],
          listModels: async () => [
            { id: 'demo-pro', name: 'Demo Pro', acceptsImages: true },
            { id: 'demo-coder', name: 'Demo Coder', acceptsImages: true },
          ],
        },
      ],
      quickConfig: {
        label: { zh: '演示网关', en: 'Demo Gateway' },
        settingsPluginId: 'demo-channel',
        recommendedRecipes: [
          {
            id: 'hybrid',
            name: { zh: '原生主力 + 演示干活', en: 'Native Lead + Demo Worker' },
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex', provider: 'demo-gw', model: 'demo-coder' },
          },
        ],
      },
    });

    const service = new PierService(
      [
        {
          adapter: makeAdapter('codex', {
            controls: { model: true, effort: true },
            models: [
              {
                id: 'codex-native',
                name: 'Codex Native',
                isDefault: true,
                acceptsImages: true,
                efforts: [],
              },
            ],
          }),
          label: 'Codex',
          source: 'src-codex',
        },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    server = buildServer({
      service,
      journal,
      providers: providerStore,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    };

    const list1 = (await (
      await fetch(`${base}/api/matters/dispatch-presets`, { headers })
    ).json()) as PresetList;
    assert.equal(list1.recommendedGroups?.length, 1);
    const hybrid = list1.recommendedGroups![0]!.presets[0]!;
    assert.equal(hybrid.id, 'ext:demo-channel:hybrid');
    assert.equal(hybrid.status, 'ready');

    const applyRes = await fetch(`${base}/api/matters/dispatch-presets/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: hybrid.id, token: hybrid.token, confirm: true }),
    });
    assert.equal(applyRes.status, 200);

    const list2 = (await (
      await fetch(`${base}/api/matters/dispatch-presets`, { headers })
    ).json()) as PresetList;
    assert.equal(list2.activeId, 'ext:demo-channel:hybrid');
    assert.equal(list2.currentSummary?.lead?.provider, 'native');
    assert.equal(list2.currentSummary?.worker?.provider, 'demo-gw');
    assert.ok(list2.undo, 'undo preset must be available after applying recommended recipe');

    const undoRes = await fetch(`${base}/api/matters/dispatch-presets/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'undo', token: list2.undo!.token, confirm: true }),
    });
    assert.equal(undoRes.status, 200);

    const list3 = (await (
      await fetch(`${base}/api/matters/dispatch-presets`, { headers })
    ).json()) as PresetList;
    assert.equal(list3.activeId, undefined);
    assert.deepEqual(list3.current, {});
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
