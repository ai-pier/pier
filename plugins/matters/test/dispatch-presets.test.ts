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

test('official strategies resolve provider tiers on the target device without overriding pinned channels or snapshots', async () => {
  const agent = 'codex';
  const provider = 'team';
  const base = { agent, agentLabel: 'Codex', canCreate: true };
  const catalog: CreateCatalogSnapshot = {
    deviceId: 'node',
    defaults: {},
    exhaustions: [],
    runtimes: [{ id: agent, label: 'Codex', canCreate: true, sourceBindingId: 'node-source' }],
    channels: [
      { ...base, mode: 'native', providerId: 'native', providerLabel: 'Native' },
      {
        ...base,
        mode: 'proxy',
        providerId: provider,
        providerLabel: 'Team',
        isDefaultGateway: true,
      },
    ],
    providers: [
      { id: provider, mode: 'proxy', label: 'Team', source: 'custom', hasCredentials: true },
    ],
  };
  const models: ReplyModels = {
    controls: { model: true, effort: false },
    models: ['large', 'regular', 'small'].map((id, i) => ({
      id: 'account/' + id,
      name: id,
      isDefault: i === 1,
      acceptsImages: true,
      efforts: [],
    })),
  };
  const reads: string[] = [];
  let emptyDefault = false;
  const host = {
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    listDevices: async () => [{ id: 'node', local: false }],
    requestAs: async (_: unknown, { url }: { url: string }) => {
      const query = new URL(url, 'http://localhost').searchParams;
      assert.equal(query.get('deviceId'), 'node');
      if (url.startsWith('/api/create/catalog')) return catalog;
      reads.push(query.get('provider')!);
      if (emptyDefault && query.get('provider') === provider) return { models: [] };
      return models;
    },
  } as unknown as PierPluginServerHost;
  const settings = parseExperimentalSettings();
  const preview = async (input: PreviewInput = {}) =>
    (
      await previewPresets(
        host,
        {},
        settings,
        { custom: [] },
        { id: 'official:single', deviceId: 'node', ...input },
      )
    ).presets[0]!;
  const plain = await preview();
  assert.equal(plain.status, 'ready');
  assert.deepEqual(reads, [provider]);
  assert.deepEqual(plain.profiles.coordinator, { agent, provider, model: 'account/regular' });
  assert.equal(plain.issues.filter((i) => i.message.includes('未声明档位')).length, 1);
  emptyDefault = true;
  const fallback = await preview();
  assert.equal(fallback.profiles.work?.provider, 'native');
  assert.ok(fallback.issues.some((i) => i.message.includes('自动匹配')));
  assert.deepEqual(reads.slice(1), [provider, 'native']);
  assert.equal((await preview({ providers: { codex: provider } })).status, 'unavailable');
  settings.dispatchProfiles.work = { agent, provider };
  assert.equal((await preview()).status, 'unavailable');
  delete settings.dispatchProfiles.work;
  emptyDefault = false;
  catalog.providers[0]!.hasCredentials = false;
  assert.equal((await preview()).profiles.work?.provider, provider, 'keyless custom gateway');
  catalog.providers[0]!.apiKeyEnv = 'TEAM_KEY';
  assert.equal((await preview({ providers: { codex: provider } })).status, 'unavailable');
  assert.equal((await preview()).profiles.work?.provider, 'native');
  delete catalog.providers[0]!.apiKeyEnv;
  catalog.providers[0]!.hasCredentials = true;
  const mapping = {
    flagship: 'large',
    balanced: 'regular',
    fast: 'small',
    referenceUrl: 'https://example.org/models',
  };
  catalog.providers[0] = {
    ...catalog.providers[0]!,
    source: 'extension',
    modelTiers: { codex: mapping },
  };
  const mapped = await preview();
  assert.notEqual(mapped.token, plain.token);
  assert.deepEqual(
    mapped.references.map((r) => r.url),
    [mapping.referenceUrl],
  );
  assert.equal(mapped.profiles.fast?.model, 'account/small');
  models.models.push({ ...models.models[0]!, id: 'large' });
  assert.equal(
    (await preview()).status,
    'partial',
    'ambiguous suffix must not silently pick a model',
  );
  models.models.pop();
  const providers = { codex: provider };
  assert.notEqual((await preview({ providers })).token, mapped.token);
  catalog.providers[0] = {
    ...catalog.providers[0]!,
    requiresCredentials: true,
    hasCredentials: false,
  };
  assert.equal((await preview({ providers })).status, 'unavailable');
  const alternate = await preview();
  assert.equal(alternate.profiles.work?.provider, 'native');
  assert.ok(alternate.issues.some((issue) => issue.message.includes('自动匹配')));
  settings.dispatchProfiles.work = { agent, provider };
  assert.equal(
    (await preview()).status,
    'unavailable',
    'do not silently replace existing assignments',
  );
  settings.dispatchProfiles.review = { agent, provider: 'native' };
  assert.equal((await preview()).status, 'unavailable', 'mixed assignments need a choice');
  const protectedRoles = await preview({ providers: { codex: 'native' }, preserveExisting: true });
  assert.equal(protectedRoles.status, 'ready');
  assert.deepEqual(new Set(protectedRoles.skippedRoles), new Set(['review', 'work']));
  assert.equal(protectedRoles.profiles.work, undefined);
  await assert.rejects(preview({ providers: { claude: 'team' } }), { code: 'invalid_request' });
  await assert.rejects(preview({ id: undefined, profiles: { work: { agent } }, providers }), {
    code: 'invalid_request',
  });
});
