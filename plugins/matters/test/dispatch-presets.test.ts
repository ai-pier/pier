import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type {
  CreateCatalogSnapshot,
  ReplyModels,
  QuotaOverviewItem,
  QuotaTarget,
} from '@ai-pier/core';
import { previewPresets, type PreviewInput } from '../src/dispatch-presets.ts';
import { parseExperimentalSettings } from '../src/store-logic.ts';

test('preview validates inferred targets, keyless extensions, image input, controls and scoped quota', async () => {
  const deviceId = 'node';
  const agent = 'codex';
  const provider = 'gateway';
  const sourceBindingId = 'source';
  const catalog: CreateCatalogSnapshot = {
    deviceId,
    defaults: {},
    exhaustions: [],
    runtimes: [{ id: agent, label: agent, canCreate: true, sourceBindingId }],
    providers: [
      { id: provider, mode: 'proxy', source: 'extension', label: provider, hasCredentials: false },
    ],
    channels: [
      {
        providerId: provider,
        providerLabel: provider,
        mode: 'proxy',
        agent,
        agentLabel: agent,
        canCreate: true,
        isDefaultGateway: true,
      },
    ],
  };
  const models: ReplyModels = {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'team/small',
        name: 'Small',
        acceptsImages: false,
        efforts: [{ id: 'low', description: '' }],
      },
    ],
  };
  const overviews: QuotaOverviewItem[] = [];
  let reads = 0;
  const host = {
    captureSubject: () => ({ id: 'local', role: 'admin' }),
    listDevices: async () => [{ id: deviceId, local: false }],
    readQuotaOverview: async () => overviews,
    requestAs: async (_subject: unknown, input: { url: string }) => {
      assert.ok(input.url.includes('deviceId=node'));
      if (input.url.startsWith('/api/create/catalog')) return catalog;
      reads++;
      return models;
    },
  } as unknown as PierPluginServerHost;
  const preview = async (profiles: PreviewInput['profiles']) =>
    (
      await previewPresets(
        host,
        {},
        parseExperimentalSettings(),
        { custom: [] },
        { profiles, deviceId },
      )
    ).presets[0]!;
  const profile = { agent, provider, model: 'team/small', effort: 'low' };
  const good = await preview({ work: profile, plan: profile });
  assert.equal(good.status, 'ready');
  assert.ok(
    good.issues.some((i) => !i.blocking),
    'unknown remote quota must be confirmed',
  );
  assert.equal(reads, 1);
  assert.equal((await preview({ work: { agent, model: 'missing' } })).status, 'unavailable');
  assert.equal((await preview({ work: { provider, model: 'missing' } })).status, 'unavailable');
  assert.equal((await preview({ visual: profile, review: profile })).status, 'partial');
  assert.equal((await preview({ work: { ...profile, effort: 'high' } })).status, 'unavailable');
  for (const key of ['model', 'effort'] as const) {
    models.controls![key] = false;
    assert.equal((await preview({ work: profile })).status, 'unavailable');
    models.controls![key] = true;
  }
  catalog.providers[0]!.requiresCredentials = true;
  assert.equal((await preview({ work: profile })).status, 'unavailable');
  catalog.providers[0]!.hasCredentials = true;
  const target: QuotaTarget = {
    deviceId,
    sourceBindingId,
    accountGeneration: '1',
    quotaScopeId: 'scope',
    owner: { kind: 'provider', providerId: provider },
  };
  const observedAt = new Date().toISOString();
  overviews.push({
    deviceId,
    status: 'ready',
    views: [
      {
        target,
        freshness: 'fresh',
        connectivity: 'online',
        current: {
          kind: 'available',
          snapshot: {
            version: 1,
            target,
            label: provider,
            observedAt,
            completeness: 'complete',
            windows: [
              {
                id: 'limit',
                label: 'Limit',
                modelMatch: { kind: 'models', modelIds: [profile.model] },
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
  assert.equal((await preview({ work: profile })).status, 'unavailable');
  target.sourceBindingId = 'different-account';
  assert.equal((await preview({ work: profile })).status, 'ready');
});
