import assert from 'node:assert/strict';
import test from 'node:test';
import { PierService } from '../src/service.ts';
import type { Adapter, LocalQuotaSnapshot } from '../src/index.ts';
import { readQuotaAttribution } from '../../sdk/src/quota-attribution.ts';

function source(): Adapter {
  return {
    agent: 'test-runtime',
    list: async () => {
      throw new Error('must not list');
    },
    lookup: async () => {
      throw new Error('must not lookup');
    },
    read: async () => {
      throw new Error('must not materialize transcript');
    },
    send: async () => {
      throw new Error('must not send');
    },
    locate: async (nativeId) => ({ nativeId, cwd: '/visible' }),
    readQuotaAttribution: async () => ({
      channel: 'native',
      nativeMode: 'subscription',
      observedAt: '2026-12-18T00:00:00.000Z',
      scope: { quotaScopeId: 'scope', accountGeneration: 'generation' },
    }),
  };
}
test('fresh service resolves quota binding by public ID without list/open or exposing adapter', async () => {
  const service = new PierService([{ source: '/private/profile', adapter: source() }], () => true);
  const [binding] = service.quotaBindings();
  const resolved = await service.quotaBindingFor(binding.sourceBindingId + '.existing');
  assert.equal(resolved.nativeId, 'existing');
  assert.equal(resolved.binding.sourceBindingId, binding.sourceBindingId);
  assert.equal('adapter' in resolved.binding, false);
  assert.equal('source' in resolved.binding, false);
  assert.equal('send' in resolved.binding, false);
  assert.equal(Object.isFrozen(resolved.binding), true);
  assert.deepEqual(await binding.readQuota({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'unsupported',
  });
  assert.equal((await resolved.binding.readQuotaAttribution('existing')).channel, 'native');
});
test('quota resolution honors native project visibility and identity', async () => {
  const adapter = source();
  const service = new PierService([{ source: '/profile', adapter }], () => false);
  await assert.rejects(service.quotaBindingFor(service.quotaBindings()[0].sourceBindingId + '.a'), {
    code: 'session_not_found',
  });
  adapter.locate = async () => ({ nativeId: 'different', cwd: '/visible' });
  const other = new PierService([{ source: '/profile', adapter }], () => true);
  await assert.rejects(other.quotaBindingFor(other.quotaBindings()[0].sourceBindingId + '.a'), {
    code: 'source_identity_mismatch',
  });
});
test('missing attribution is unknown, never default native; cancellation is respected', async () => {
  const adapter = source();
  delete adapter.readQuotaAttribution;
  const binding = new PierService([{ source: '/profile', adapter }], () => true).quotaBindings()[0];
  const result = await binding.readQuotaAttribution('a');
  assert.equal(result.channel, 'unknown');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(binding.readQuota({ mode: 'refresh', signal: controller.signal }), {
    name: 'AbortError',
  });
});
test('read-only quota facade delegates the same adapter owner and preserves observation', async () => {
  const snapshot: LocalQuotaSnapshot = {
    version: 1,
    label: 'Profile',
    observedAt: '2026-12-18T00:00:00.000Z',
    completeness: 'complete',
    windows: [],
    scope: { quotaScopeId: 'scope', accountGeneration: 'generation' },
  };
  const adapter = source();
  adapter.readQuota = async () => ({ kind: 'available', snapshot });
  adapter.quotaScope = async () => snapshot.scope;
  Object.defineProperty(adapter, 'quotaCapabilities', {
    value: { passive: true, active: 'supported' },
  });
  const binding = new PierService([{ source: '/profile', adapter }], () => true).quotaBindings()[0];
  assert.deepEqual(await binding.quotaScope(), snapshot.scope);
  assert.deepEqual(await binding.readQuota({ mode: 'refresh' }), { kind: 'available', snapshot });
  assert.deepEqual(binding.quotaCapabilities, adapter.quotaCapabilities);
});
test('SDK attribution uses existing authenticated transport and encoded lightweight path', async () => {
  let path = '';
  let signal: AbortSignal | null | undefined;
  const controller = new AbortController();
  await readQuotaAttribution(
    {
      requestJson: async <T>(url: string, init?: RequestInit) => {
        path = url;
        signal = init?.signal;
        return { channel: 'unknown' } as T;
      },
    },
    'source.id/session',
    { signal: controller.signal },
  );
  assert.equal(path, '/api/sessions/source.id%2Fsession/quota-attribution');
  assert.equal(signal, controller.signal);
  assert.throws(() => readQuotaAttribution({ requestJson: async <T>() => ({}) as T }, ''));
});

test('lightweight quota resolution does not expose upstream bodies in failures', async () => {
  const adapter = source();
  adapter.locate = async () => {
    throw new Error('upstream-private-detail');
  };
  const service = new PierService([{ source: '/private/profile', adapter }], () => true);
  await assert.rejects(
    service.quotaBindingFor(service.quotaBindings()[0].sourceBindingId + '.a'),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'source_unavailable' &&
      !error.message.includes('upstream-private-detail'),
  );
});
