import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeProviderCapabilities,
  PierError,
  providerRemoteCompactionModes,
  type ProviderCapabilities,
  type ProviderRemoteCompactionMode,
} from '../src/index.ts';
import {
  normalizeProviderCapabilities as normalizeFromRuntime,
  providerRemoteCompactionModes as modesFromRuntime,
  type ExtensionProviderDefinition,
  type ProviderCapabilities as RuntimeProviderCapabilities,
} from '../src/runtime.ts';

test('providerRemoteCompactionModes and core/runtime exports stay aligned', () => {
  assert.deepEqual(providerRemoteCompactionModes, ['v2']);
  assert.equal(modesFromRuntime, providerRemoteCompactionModes);
  assert.equal(normalizeFromRuntime, normalizeProviderCapabilities);

  const mode: ProviderRemoteCompactionMode = 'v2';
  const caps: ProviderCapabilities = { remoteCompaction: mode };
  const runtimeCaps: RuntimeProviderCapabilities = caps;
  const def: ExtensionProviderDefinition = {
    id: 'test-gw',
    label: 'Test Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.test/v1',
    capabilities: runtimeCaps,
  };
  assert.deepEqual(def.capabilities, { remoteCompaction: 'v2' });
});

test('normalizeProviderCapabilities accepts valid values and omits empty/absent capabilities', () => {
  assert.equal(normalizeProviderCapabilities(undefined), undefined);
  assert.equal(normalizeProviderCapabilities({}), undefined);
  assert.equal(normalizeProviderCapabilities({ remoteCompaction: undefined }), undefined);

  const normalized = normalizeProviderCapabilities({ remoteCompaction: 'v2' });
  assert.deepEqual(normalized, { remoteCompaction: 'v2' });
  assert.equal(Object.isFrozen(normalized), true);

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    remoteCompaction: 'v2',
  });
  const normalizedNullProto = normalizeProviderCapabilities(nullProto);
  assert.deepEqual(normalizedNullProto, { remoteCompaction: 'v2' });
  assert.equal(Object.isFrozen(normalizedNullProto), true);
});

test('normalizeProviderCapabilities rejects invalid or unknown capability inputs fail-closed', () => {
  const invalidCases: unknown[] = [
    null,
    'v2',
    123,
    true,
    ['v2'],
    new Date(),
    { remoteCompaction: 'v1' },
    { remoteCompaction: 'invalid' },
    { remoteCompaction: '' },
    { remoteCompaction: ' v2 ' },
    { remoteCompaction: 2 },
    { remoteCompaction: true },
    { remoteCompaction: null },
    { remoteCompaction: {} },
    { remote_compaction: 'v2' },
    { remoteCompaction: 'v2', unknownFlag: true },
    JSON.parse('{"__proto__":{"polluted":true}}'),
    JSON.parse('{"remoteCompaction":"v2","__proto__":{"polluted":true}}'),
    { constructor: 'polluted' },
    { remoteCompaction: 'v2', constructor: { prototype: {} } },
  ];

  for (const candidate of invalidCases) {
    assert.throws(
      () => normalizeProviderCapabilities(candidate),
      (error: unknown) =>
        error instanceof PierError && error.code === 'invalid_provider' && error.status === 400,
      `Expected fail-closed rejection for: ${String(candidate)}`,
    );
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
