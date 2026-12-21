import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pierDatabase } from '../packages/core/src/local.ts';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PierService } from '../packages/core/src/service.ts';
import type {
  Adapter,
  LocalQuotaReadResult,
  LocalQuotaService,
  Session,
  LocalQuotaScope,
  LocalSessionQuotaAttribution,
  QuotaReadOptions,
  QuotaWindow,
} from '../packages/core/src/index.ts';
import { channel } from 'node:diagnostics_channel';
import {
  DeviceQuotaService,
  type QuotaDiagnosticFields,
} from '../apps/daemon/src/quota-service.ts';
import {
  sanitizeBrokerDiagnosticEvent,
  subscribeRuntimeBrokerDiagnostics,
} from '../apps/daemon/src/runtime-broker-diagnostics.ts';
import { quotaFlightKey } from '../apps/daemon/src/quota-observations.ts';
import {
  QuotaStore,
  quotaRecordKey,
  unverifiedScopeSource,
} from '../apps/daemon/src/quota-store.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { readFederatedQuotaAttribution } from '../apps/daemon/src/federated-quota.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createProviderQuotaReader } from '../apps/daemon/src/provider-quota.ts';
import { localQuotaReadSchema } from '../apps/daemon/src/quota-schema.ts';
import { sessionProviderProvenance } from '../apps/daemon/src/storage/session-provider-provenance.ts';

const initial = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
function window(id: string, time: number): QuotaWindow {
  return {
    id,
    label: id,
    observedAt: iso(time),
    source: 'active',
    modelMatch: { kind: 'all' },
    metric: { kind: 'percent', usedPercent: 25, remainingPercent: 75 },
    windowSeconds: 604800,
  };
}
function available(
  scope: LocalQuotaScope,
  time: number,
  windows = [window('weekly', time)],
  completeness: 'complete' | 'partial' = 'complete',
): LocalQuotaReadResult {
  return {
    kind: 'available',
    snapshot: { version: 1, scope, label: 'Account', observedAt: iso(time), completeness, windows },
  };
}
function fixture(
  scope: () => LocalQuotaScope | undefined,
  read: (options: QuotaReadOptions) => Promise<LocalQuotaReadResult>,
  attribution: () => LocalSessionQuotaAttribution = () => ({
    channel: 'native',
    nativeMode: 'subscription',
    scope: scope(),
    observedAt: iso(initial),
  }),
  assigned: () => string | undefined = () => 'native',
  passive = false,
) {
  const adapter: Adapter = {
    agent: 'codex',
    quotaCapabilities: { passive, active: 'supported' },
    quotaScope: async () => scope(),
    readQuota: read,
    readQuotaAttribution: async () => attribution(),
    sessionProvider: assigned,
    list: async () => {
      throw new Error('must not list');
    },
    locate: async (nativeId) => ({ nativeId, cwd: '/tmp' }),
    lookup: async () => {
      throw new Error('must not lookup with locate present');
    },
    read: async () => {
      throw new Error('must not materialize transcript');
    },
    send: async () => {
      throw new Error('not a quota operation');
    },
  };
  return new PierService([{ source: '/isolated/profile', adapter }], () => true);
}
const providerReader = createProviderQuotaReader(
  () => [],
  () => undefined,
);

test('TTL, single-flight, persisted cooldown and direct public-ID read survive a fresh service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-'));
  let store = new QuotaStore(dir);
  let now = initial;
  const scope = store.scope('runtime');
  let reads = 0;
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = fixture(
    () => scope,
    async () => {
      reads++;
      await wait;
      return available(scope, now);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  let quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    assert.equal((await quota.read(source, owner, { mode: 'cached' })).current.kind, 'unavailable');
    const a = quota.read(source, owner, { mode: 'refresh' });
    const b = quota.read(source, owner, { mode: 'refresh' });
    release();
    const [one, two] = await Promise.all([a, b]);
    assert.deepEqual(one, two);
    assert.equal(reads, 1);
    assert.equal(one.freshness, 'fresh');
    assert.equal((await quota.attribution(source + '.existing')).channel, 'native');
    store.close();
    store = new QuotaStore(dir);
    quota = new DeviceQuotaService({
      deviceId: 'device',
      service: fixture(
        () => scope,
        async () => {
          reads++;
          return available(scope, now);
        },
      ),
      store,
      providers: providerReader,
      clock: () => now,
    });
    await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(reads, 1, 'restart must preserve cooldown');
    assert.equal((await quota.attribution(source + '.existing')).channel, 'native');
    now += 60_001;
    assert.equal((await quota.read(source, owner, { mode: 'cached' })).freshness, 'stale');
    await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(reads, 2);
    assert.equal((await stat(join(dir, 'provider-quota.sqlite'))).mode & 0o777, 0o600);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('429 retryAt, failure + lastSnapshot and account generation are independent facts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-'));
  const store = new QuotaStore(dir);
  let now = initial;
  let scope = store.scope('runtime', 'account-one');
  let result: LocalQuotaReadResult = available(scope, now);
  const service = fixture(
    () => scope,
    async () => result,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    await quota.read(source, owner, { mode: 'refresh' });
    now += 60_001;
    result = { kind: 'failed', code: 'rate-limited', retryAt: iso(now + 120_000) };
    const failed = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(failed.current.kind, 'failed');
    assert.equal(failed.freshness, 'stale');
    assert.equal(failed.lastSnapshot?.windows[0].metric.kind, 'percent');
    assert.equal(failed.nextRefreshAt, result.retryAt);
    scope = store.scope('runtime', 'account-two');
    const changed = await quota.read(source, owner, { mode: 'cached' });
    assert.equal(changed.lastSnapshot, undefined);
    assert.equal(changed.current.kind, 'unavailable');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('partial updates retain each window timestamp; complete baseline replaces the collection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-'));
  const store = new QuotaStore(dir);
  let now = initial;
  const scope = store.scope('runtime');
  let result = available(scope, now, [window('weekly', now), window('short', now)]);
  const service = fixture(
    () => scope,
    async () => result,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    await quota.read(source, owner, { mode: 'refresh' });
    now += 60_001;
    result = available(scope, now, [window('short', now)], 'partial');
    const partial = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(partial.lastSnapshot?.windows.length, 2);
    assert.equal(
      partial.lastSnapshot?.windows.find((w) => w.id === 'weekly')?.observedAt,
      iso(initial),
    );
    assert.equal(partial.freshness, 'stale');
    now += 60_001;
    result = available(scope, now, [window('short', now)]);
    const complete = await quota.read(source, owner, { mode: 'refresh' });
    assert.deepEqual(
      complete.lastSnapshot?.windows.map((w) => w.id),
      ['short'],
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('malformed percentage fails at the producer boundary, timeout does not retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  let reads = 0;
  const service = fixture(
    () => scope,
    async () => {
      reads++;
      return new Promise(() => undefined);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    timeoutMs: 5,
  });
  const hold = setTimeout(() => undefined, 1000);
  try {
    const invalid = available(scope, initial, [
      {
        ...window('bad', initial),
        metric: { kind: 'percent', usedPercent: 101, remainingPercent: -1 },
      },
    ]);
    assert.equal(localQuotaReadSchema.safeParse(invalid).success, false);
    const timed = await quota.read(
      source,
      { kind: 'runtime', agent: 'codex' },
      { mode: 'refresh' },
    );
    assert.deepEqual(timed.current, { kind: 'failed', code: 'timeout' });
    assert.equal(reads, 1);
  } finally {
    clearTimeout(hold);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('host/source conflict and absent legacy rows fail closed; explicit native is durable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  const service = fixture(
    () => scope,
    async () => available(scope, initial),
    undefined,
    () => 'proxy-codex',
  );
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
  });
  let journal = new SendJournal(dir);
  try {
    const attribution = await quota.attribution(
      service.quotaBindings()[0].sourceBindingId + '.existing',
    );
    assert.equal(attribution.channel, 'unknown');
    if (attribution.channel === 'unknown') assert.equal(attribution.reason, 'conflict');
    assert.deepEqual(
      sessionProviderProvenance(journal.sessionProviders('source').assigned('old')),
      { channel: 'unknown', reason: 'missing-provenance' },
    );
    journal.sessionProviders('source').remember('new', 'native');
    journal.close();
    journal = new SendJournal(dir);
    assert.equal(journal.sessionProviders('source').assigned('new'), 'native');
    assert.equal(journal.sessionProviders('source').assigned('old'), undefined);
  } finally {
    journal.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('fresh HTTP instance reads attribution directly and session-read does not grant quota-read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-http-'));
  const store = new QuotaStore(dir);
  const journal = new SendJournal(dir);
  const scope = store.scope('runtime');
  const service = fixture(
    () => scope,
    async () => available(scope, initial),
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
  });
  const app = buildServer({
    service,
    journal,
    quota,
    policy: {
      resolvePrincipal: async () => ({ id: 'viewer', role: 'user' }),
      authorizeSession: async () => true,
      authorizeResource: async () => false,
    },
  });
  try {
    const hidden = await app.inject({
      method: 'GET',
      url: '/api/sessions/' + source + '.existing/quota-attribution',
      headers: { authorization: 'Bearer viewer' },
    });
    assert.equal(hidden.statusCode, 200, hidden.body);
    const channel = JSON.parse(hidden.body) as Record<string, unknown>;
    assert.equal(channel.channel, 'native');
    assert.equal(channel.quotaTarget, undefined);
    const permitted = await app.inject({
      method: 'GET',
      url: '/api/sessions/' + source + '.existing/quota-attribution',
      headers: { authorization: 'Bearer ' + journal.token },
    });
    assert.equal(permitted.statusCode, 200, permitted.body);
    assert.equal(
      (JSON.parse(permitted.body) as { quotaTarget?: { quotaScopeId: string } }).quotaTarget
        ?.quotaScopeId,
      scope.quotaScopeId,
    );
  } finally {
    await app.close();
    journal.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('explicit persisted proxy label works without a quota-capable adapter; old absent records remain unknown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-proxy-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  const providers = new ProviderStore(dir, {});
  providers.upsert({
    id: 'custom-gateway',
    label: 'Custom Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.test/v1',
  });
  const service = fixture(
    () => scope,
    async () => available(scope, initial),
    () => ({ channel: 'unknown', reason: 'missing-provenance', observedAt: iso(initial) }),
    () => 'custom-gateway',
  );
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providers.quotaReader(),
  });
  try {
    const result = await quota.attribution(
      service.quotaBindings()[0].sourceBindingId + '.existing',
    );
    assert.equal(result.channel, 'provider');
    if (result.channel === 'provider') {
      assert.equal(result.providerLabel, 'Custom Gateway');
      assert.equal(result.quotaTarget, undefined);
    }
  } finally {
    await providers.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cold adapter preserves persisted scope cooldown but historical snapshot stays unassociated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-cold-'));
  let store = new QuotaStore(dir);
  let now = initial;
  const scope = store.scope('runtime');
  let reads = 0;
  const service = fixture(
    () => scope,
    async () => {
      reads++;
      return available(scope, now);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const first = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const baseline = await first.read(source, owner, { mode: 'refresh' });
    store.close();
    store = new QuotaStore(dir);
    let live: LocalQuotaScope | undefined;
    const cold = fixture(
      () => live,
      async () => {
        reads++;
        live = scope;
        return available(scope, now);
      },
    );
    const quota = new DeviceQuotaService({
      deviceId: 'device',
      service: cold,
      store,
      providers: providerReader,
      clock: () => now,
    });
    const cached = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(cached.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(cached.freshness, 'stale');
    assert.deepEqual(cached.lastSnapshot, baseline.lastSnapshot);
    assert.equal(cached.nextRefreshAt, baseline.nextRefreshAt);
    await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(reads, 1, 'cold adapter must not bypass prior scope cooldown');
    const attribution = await quota.attribution(source + '.existing');
    assert.equal(attribution.channel, 'native');
    assert.equal('quotaTarget' in attribution ? attribution.quotaTarget : undefined, undefined);
    now += 60_001;
    const refreshed = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(reads, 2);
    assert.equal(refreshed.current.kind, 'available');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('caller abort propagates its exact reason after persisting the attempted cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-abort-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  const controller = new AbortController();
  let began: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const service = fixture(
    () => scope,
    async () => {
      began();
      return new Promise(() => undefined);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
  });
  const reason = new Error('caller cancelled quota view');
  try {
    const pending = quota.read(
      source,
      { kind: 'runtime', agent: 'codex' },
      { mode: 'refresh', signal: controller.signal },
    );
    await started;
    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    const cached = await quota.read(
      source,
      { kind: 'runtime', agent: 'codex' },
      { mode: 'cached' },
    );
    assert.deepEqual(cached.current, { kind: 'failed', code: 'upstream-error' });
    assert.ok(cached.nextRefreshAt);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('passive cached observations commit at the device owner and never conceal active failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-passive-'));
  let store = new QuotaStore(dir);
  let now = initial;
  const scope = store.scope('runtime');
  let activeReads = 0;
  const activeFailure = {
    kind: 'failed',
    code: 'rate-limited',
    retryAt: iso(initial + 120_000),
  } as const;
  let event: LocalQuotaReadResult = available(
    scope,
    now,
    [{ ...window('weekly', now), source: 'event' }],
    'partial',
  );
  const service = fixture(
    () => scope,
    async (options) => {
      if (options.mode === 'refresh') {
        activeReads++;
        return activeFailure;
      }
      return event;
    },
    undefined,
    undefined,
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  let quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const first = await quota.read(source, owner, { mode: 'cached' });
    assert.equal(first.current.kind, 'available');
    assert.equal(first.lastSnapshot?.windows[0].source, 'event');
    assert.equal(activeReads, 0, 'normal GET must never invoke an active read');
    const failed = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(failed.current.kind, 'failed');
    now += 1000;
    event = available(scope, now, [{ ...window('weekly', now), source: 'event' }], 'partial');
    const updated = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(updated.current, activeFailure);
    assert.equal(updated.lastSnapshot?.windows[0].observedAt, iso(now));
    assert.equal(updated.freshness, 'stale');
    assert.equal(activeReads, 1);
    store.close();
    store = new QuotaStore(dir);
    quota = new DeviceQuotaService({
      deviceId: 'device',
      service: fixture(
        () => scope,
        async () => event,
        undefined,
        undefined,
        true,
      ),
      store,
      providers: providerReader,
      clock: () => now,
    });
    const persisted = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(persisted.current, activeFailure);
    assert.equal(persisted.lastSnapshot?.windows[0].observedAt, iso(now));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('trusted refresh scope fencing prevents queries or disclosure after account generation changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-fence-'));
  const store = new QuotaStore(dir);
  const authorized = store.scope('runtime', 'first-account');
  let live = store.scope('runtime', 'second-account');
  let reads = 0;
  let changeDuringRead = false;
  const service = fixture(
    () => live,
    async () => {
      reads++;
      if (changeDuringRead) live = store.scope('runtime', 'third-account');
      return available(live, initial);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
  });
  try {
    const denied = await quota.read(source, owner, { mode: 'refresh', expectedScope: authorized });
    assert.deepEqual(denied.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(denied.target.accountGeneration, authorized.accountGeneration);
    assert.equal(denied.lastSnapshot, undefined);
    assert.equal(reads, 0, 'an outdated ACL-authorized scope must not query the new account');
    const second = live;
    changeDuringRead = true;
    const changed = await quota.read(source, owner, { mode: 'refresh', expectedScope: second });
    assert.deepEqual(changed.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(changed.target.accountGeneration, second.accountGeneration);
    assert.equal(changed.lastSnapshot, undefined);
    assert.equal(reads, 1);
    assert.equal(
      (await quota.read(source, owner, { mode: 'cached' })).lastSnapshot,
      undefined,
      'new account observation was not accepted for the old authorization',
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('initial explicit observation establishes a real scope without list/open or a placeholder fence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-initial-'));
  const store = new QuotaStore(dir);
  let live: LocalQuotaScope | undefined;
  let reads = 0;
  const service = fixture(
    () => live,
    async () => {
      reads++;
      live = store.scope('official-runtime-account');
      return available(live, initial);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => initial,
  });
  try {
    const unknown = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(unknown.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(unknown.lastSnapshot, undefined);
    assert.equal(reads, 0);
    // Only the Hub's independently authorized broad device/source observation omits expectedScope.
    const observed = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(observed.current.kind, 'available');
    assert.equal(reads, 1);
    assert.equal(observed.target.quotaScopeId, live?.quotaScopeId);
    assert.notEqual(observed.target.quotaScopeId, unknown.target.quotaScopeId);
    const bound = await quota.attribution(source + '.existing');
    assert.equal(bound.channel, 'native');
    if (bound.channel === 'native')
      assert.equal(bound.quotaTarget?.quotaScopeId, live?.quotaScopeId);
    const fenced = await quota.read(source, owner, { mode: 'refresh', expectedScope: live });
    assert.equal(fenced.current.kind, 'available');
    assert.equal(reads, 1, 'initial observation carries cooldown to the confirmed real scope');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('explicit native launch evidence survives an unsupported source reader without inventing a quota binding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-launch-'));
  const store = new QuotaStore(dir);
  const adapter: Adapter = {
    agent: 'custom-runtime',
    sessionProvider: () => 'native',
    locate: async (nativeId) => ({ nativeId, cwd: '/tmp' }),
    list: async () => {
      throw new Error('must not list');
    },
    lookup: async () => {
      throw new Error('must not lookup');
    },
    read: async () => {
      throw new Error('must not read transcript');
    },
    send: async () => {
      throw new Error('not a quota operation');
    },
  };
  const service = new PierService([{ source: '/isolated/unsupported', adapter }], () => true);
  const source = service.quotaBindings()[0].sourceBindingId;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
  });
  try {
    const launched = await quota.attribution(source + '.existing');
    assert.equal(launched.channel, 'native');
    if (launched.channel === 'native') {
      assert.equal(launched.nativeMode, 'unknown');
      assert.equal(launched.quotaTarget, undefined);
    }
    assert.deepEqual(
      (await quota.read(source, { kind: 'runtime', agent: 'custom-runtime' }, { mode: 'cached' }))
        .current,
      { kind: 'unavailable', reason: 'unsupported' },
    );
    const old = new PierService(
      [
        {
          source: '/isolated/unsupported',
          adapter: { ...adapter, sessionProvider: () => undefined },
        },
      ],
      () => true,
    );
    const oldQuota = new DeviceQuotaService({
      deviceId: 'device',
      service: old,
      store,
      providers: providerReader,
    });
    const absent = await oldQuota.attribution(source + '.legacy');
    assert.equal(absent.channel, 'unknown');
    if (absent.channel === 'unknown') assert.equal(absent.reason, 'missing-provenance');
    for (const reason of ['conflict', 'source-unavailable'] as const) {
      const conflicted = new PierService(
        [
          {
            source: '/isolated/unsupported',
            adapter: {
              ...adapter,
              readQuotaAttribution: async () => ({
                channel: 'unknown',
                reason,
                observedAt: iso(initial),
              }),
            },
          },
        ],
        () => true,
      );
      const conflictedQuota = new DeviceQuotaService({
        deviceId: 'device',
        service: conflicted,
        store,
        providers: providerReader,
      });
      const result = await conflictedQuota.attribution(source + '.existing');
      assert.equal(result.channel, 'unknown');
      if (result.channel === 'unknown') assert.equal(result.reason, reason);
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('provider definition owns quota scope even when runtime attribution only reports its provider ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-provider-owner-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('provider-account');
  const providers = new ProviderStore(dir, {});
  let providerReads = 0;
  let nativeCalls = 0;
  providers.registerExtension('quota-fixture', {
    providers: [
      {
        id: 'custom-gateway',
        label: 'Custom Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://gateway.example.test/v1',
        quotaCapabilities: { passive: false, active: 'supported' },
        quotaScope: async () => scope,
        readQuota: async () => {
          providerReads++;
          return available(scope, initial);
        },
      },
      {
        id: 'unsupported-gateway',
        label: 'Unsupported Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://unsupported.example.test/v1',
        quotaCapabilities: { passive: false, active: 'unsupported' },
        quotaScope: async () => scope,
      },
    ],
  });
  let source: LocalSessionQuotaAttribution = {
    channel: 'provider',
    providerId: 'custom-gateway',
    observedAt: iso(initial),
  };
  let host = 'custom-gateway';
  const service = fixture(
    () => {
      nativeCalls++;
      throw new Error('must not read native account scope for provider');
    },
    async () => {
      nativeCalls++;
      throw new Error('must not read native quota for provider');
    },
    () => source,
    () => host,
  );
  const bindingId = service.quotaBindings()[0].sourceBindingId;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providers.quotaReader(),
    clock: () => initial,
  });
  try {
    const attributed = await quota.attribution(bindingId + '.existing');
    assert.equal(attributed.channel, 'provider');
    if (attributed.channel === 'provider') {
      assert.equal(attributed.providerLabel, 'Custom Gateway');
      assert.equal(attributed.quotaTarget?.quotaScopeId, scope.quotaScopeId);
      assert.deepEqual(attributed.quotaTarget?.owner, {
        kind: 'provider',
        providerId: 'custom-gateway',
      });
      const read = await quota.read(
        bindingId,
        { kind: 'provider', providerId: 'custom-gateway' },
        { mode: 'refresh', expectedScope: scope },
      );
      assert.equal(read.current.kind, 'available');
    }
    assert.equal(providerReads, 1);
    source = { channel: 'unknown', reason: 'missing-provenance', observedAt: iso(initial) };
    const persistedHost = await quota.attribution(bindingId + '.host-launched');
    assert.equal(persistedHost.channel, 'provider');
    if (persistedHost.channel === 'provider')
      assert.equal(persistedHost.quotaTarget?.quotaScopeId, scope.quotaScopeId);
    source = {
      channel: 'provider',
      providerId: 'custom-gateway',
      scope: { ...scope, accountGeneration: 'conflicting-generation' },
      observedAt: iso(initial),
    };
    const conflict = await quota.attribution(bindingId + '.conflict');
    assert.equal(conflict.channel, 'unknown');
    if (conflict.channel === 'unknown') assert.equal(conflict.reason, 'conflict');
    source = { channel: 'provider', providerId: 'unsupported-gateway', observedAt: iso(initial) };
    host = 'unsupported-gateway';
    const unsupported = await quota.attribution(bindingId + '.unsupported');
    assert.equal(unsupported.channel, 'provider');
    if (unsupported.channel === 'provider') {
      assert.equal(unsupported.providerLabel, 'Unsupported Gateway');
      assert.equal(unsupported.quotaTarget, undefined);
    }
    assert.equal(nativeCalls, 0);
  } finally {
    await providers.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('SQLite legacy provider rows migrate with no invented launch account proof', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-legacy-schema-'));
  const db = new DatabaseSync(join(dir, pierDatabase));
  db.exec(
    "CREATE TABLE session_providers(source TEXT NOT NULL,native_id TEXT NOT NULL,provider_id TEXT NOT NULL,PRIMARY KEY(source,native_id)); INSERT INTO session_providers VALUES('source','old','native');",
  );
  db.close();
  const journal = new SendJournal(dir);
  const scope = { quotaScopeId: 'launch-scope', accountGeneration: 'launch-generation' };
  try {
    const handle = journal.sessionProviders('source');
    assert.equal(handle.assigned('old'), 'native');
    assert.equal(handle.scope?.('old'), undefined);
    await handle.remember('new', 'native', scope);
    assert.deepEqual(handle.scope?.('new'), scope);
    const simultaneous = new SendJournal(dir);
    try {
      assert.deepEqual(simultaneous.sessionProviders('source').scope?.('new'), scope);
      assert.equal(simultaneous.sessionProviders('source').scope?.('old'), undefined);
    } finally {
      simultaneous.close();
    }
    await handle.remember('new', 'native');
    assert.equal(
      handle.scope?.('new'),
      undefined,
      'an unproven new launch clears prior scope instead of guessing',
    );
  } finally {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a later valid passive observation clears only passive protocol failure across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-passive-schema-'));
  let store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  let now = initial;
  let event: LocalQuotaReadResult = available(
    scope,
    now,
    [{ ...window('weekly', now), source: 'event' }],
    'partial',
  );
  const make = () =>
    fixture(
      () => scope,
      async () => event,
      undefined,
      undefined,
      true,
    );
  let service = make();
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  let quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const baseline = await quota.read(source, owner, { mode: 'cached' });
    assert.equal(baseline.current.kind, 'available');
    event = { kind: 'failed', code: 'protocol-error' };
    const malformed = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(malformed.current, event);
    assert.deepEqual(malformed.lastSnapshot, baseline.lastSnapshot);
    assert.equal(store.activeFailure(quotaFlightKey(malformed.target)), false);
    store.close();
    store = new QuotaStore(dir);
    service = make();
    quota = new DeviceQuotaService({
      deviceId: 'device',
      service,
      store,
      providers: providerReader,
      clock: () => now,
    });
    assert.deepEqual((await quota.read(source, owner, { mode: 'cached' })).current, event);
    now += 1000;
    event = available(scope, now, [{ ...window('weekly', now), source: 'event' }], 'partial');
    const valid = await quota.read(source, owner, { mode: 'cached' });
    assert.equal(valid.current.kind, 'available');
    assert.equal(valid.freshness, 'fresh');
    assert.equal(valid.lastSnapshot?.observedAt, iso(now));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('active outcome and current view commit atomically when persistence fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-active-atomic-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  const service = fixture(
    () => scope,
    async () => available(scope, initial),
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => initial,
  });
  const db = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
  try {
    const baseline = await quota.read(source, owner, { mode: 'refresh' });
    const key = quotaRecordKey(source, owner);
    const flightKey = quotaFlightKey(baseline.target);
    db.exec(
      "CREATE TRIGGER quota_reject_outcome BEFORE INSERT ON quota_active_outcomes BEGIN SELECT RAISE(ABORT,'outcome blocked'); END;",
    );
    assert.throws(
      () =>
        store.writeActive(
          key,
          { ...baseline, current: { kind: 'failed', code: 'protocol-error' }, freshness: 'stale' },
          flightKey,
        ),
      /outcome blocked/,
    );
    assert.equal(store.read(key)?.current.kind, 'available');
    assert.equal(store.activeFailure(flightKey), false);
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('delayed passive event cannot resurrect availability after a concurrent active 429 commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-passive-race-failure-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  let release: () => void = () => undefined;
  let began: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const failure = {
    kind: 'failed',
    code: 'rate-limited',
    retryAt: iso(initial + 120_000),
  } as const;
  const service = fixture(
    () => scope,
    async (options) => {
      if (options.mode === 'refresh') return failure;
      began();
      await gate;
      return available(
        scope,
        initial,
        [{ ...window('weekly', initial), source: 'event' }],
        'partial',
      );
    },
    undefined,
    undefined,
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => initial,
  });
  try {
    const passive = quota.read(source, owner, { mode: 'cached' });
    await started;
    assert.deepEqual((await quota.read(source, owner, { mode: 'refresh' })).current, failure);
    release();
    const result = await passive;
    assert.deepEqual(result.current, failure);
    assert.equal(result.lastSnapshot?.windows[0].source, 'event');
    assert.equal(result.freshness, 'stale');
    assert.equal(store.read(quotaRecordKey(source, owner))?.current.kind, 'failed');
  } finally {
    release();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('delayed old complete passive baseline never replaces a newer active success inside commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-passive-race-success-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime');
  let now = initial;
  let release: () => void = () => undefined;
  let began: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const old = available(scope, initial);
  const service = fixture(
    () => scope,
    async (options) => {
      if (options.mode === 'refresh' && now === initial) return available(scope, initial);
      if (options.mode === 'refresh')
        return available(scope, now, [
          {
            ...window('weekly', now),
            metric: { kind: 'percent', usedPercent: 40, remainingPercent: 60 },
          },
        ]);
      began();
      await gate;
      return old;
    },
    undefined,
    undefined,
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const baseline = await quota.read(source, owner, { mode: 'refresh' });
    now += 60_001;
    const passive = quota.read(source, owner, { mode: 'cached' });
    await started;
    const active = await quota.read(source, owner, { mode: 'refresh' });
    release();
    const result = await passive;
    assert.equal(result.current.kind, 'available');
    assert.equal(result.lastSnapshot?.observedAt, iso(now));
    assert.deepEqual(result.lastSnapshot?.windows[0].metric, {
      kind: 'percent',
      usedPercent: 40,
      remainingPercent: 60,
    });
    assert.equal(result.nextRefreshAt, active.nextRefreshAt);
    // The transaction itself also protects against an already-captured old view.
    const committed = store.writePassive(
      quotaRecordKey(source, owner),
      baseline,
      quotaFlightKey(baseline.target),
      now,
      60_000,
    );
    assert.equal(committed.lastSnapshot?.observedAt, iso(now));
    assert.deepEqual(committed.lastSnapshot?.windows[0].metric, {
      kind: 'percent',
      usedPercent: 40,
      remainingPercent: 60,
    });
    assert.equal(committed.nextRefreshAt, active.nextRefreshAt);
    assert.equal(committed.freshness, 'fresh');
  } finally {
    release();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('delayed passive old generation cannot overwrite a newer live and persisted account target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-passive-race-generation-'));
  const store = new QuotaStore(dir);
  let scope = store.scope('runtime', 'first-account');
  const oldScope = scope;
  let release: () => void = () => undefined;
  let began: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const service = fixture(
    () => scope,
    async (options) => {
      if (options.mode === 'refresh') {
        scope = store.scope('runtime', 'second-account');
        return available(scope, initial);
      }
      began();
      await gate;
      return available(
        oldScope,
        initial,
        [{ ...window('weekly', initial), source: 'event' }],
        'partial',
      );
    },
    undefined,
    undefined,
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => initial,
  });
  try {
    const passive = quota.read(source, owner, { mode: 'cached' });
    await started;
    const active = await quota.read(source, owner, { mode: 'refresh' });
    release();
    const result = await passive;
    assert.equal(result.target.accountGeneration, active.target.accountGeneration);
    assert.equal(result.current.kind, 'available');
    assert.equal(
      store.read(quotaRecordKey(source, owner))?.target.accountGeneration,
      active.target.accountGeneration,
    );
    assert.notEqual(result.target.accountGeneration, oldScope.accountGeneration);
  } finally {
    release();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('offline attribution gets actual runtime identity from durable paired metadata, never compatible namespace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-offline-identity-'));
  const deviceId = '11111111-1111-4111-8111-111111111111';
  const bindingId = 'compat-runtime.111111111111111111111111';
  const id = bindingId + '.existing';
  const record: Session = {
    id,
    nativeId: 'existing',
    agent: 'custom-runtime',
    cwd: '/tmp',
    title: 'Synthetic session',
    updatedAt: iso(initial),
    activity: { state: 'idle' },
  };
  let devices = new DevicesStore(dir);
  devices.enroll(deviceId, 'Offline device', 'synthetic-device-token');
  devices.snapshot(deviceId, [record], []);
  devices.close();
  devices = new DevicesStore(dir);
  const hub = new DeviceHub(devices);
  let localCalls = 0;
  let rpcCalls = 0;
  const local: LocalQuotaService = {
    async list() {
      localCalls++;
      throw new Error('must not list local native scopes');
    },
    async read() {
      localCalls++;
      throw new Error('must not read local native quota');
    },
    async attribution() {
      localCalls++;
      throw new Error('must not use local native attribution');
    },
  };
  hub.call = async () => {
    rpcCalls++;
    throw new Error('must not call an offline device');
  };
  try {
    const known = await readFederatedQuotaAttribution(hub, local, remoteSession(deviceId, id));
    assert.equal(known.agent, 'custom-runtime');
    assert.equal(known.sourceBindingId, bindingId);
    assert.equal(known.deviceId, deviceId);
    assert.equal(known.channel, 'unknown');
    if (known.channel === 'unknown') assert.equal(known.reason, 'source-unavailable');
    const missing = await readFederatedQuotaAttribution(
      hub,
      local,
      remoteSession(deviceId, bindingId + '.missing'),
    );
    assert.equal(missing.agent, 'unknown');
    assert.notEqual(missing.agent, 'compat-runtime');
    assert.equal(localCalls, 0);
    assert.equal(rpcCalls, 0);
  } finally {
    await hub.close();
    devices.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('historical failed probe on the synthetic placeholder is established on the first refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-synthetic-failed-'));
  const store = new QuotaStore(dir);
  let now = initial;
  let live: LocalQuotaScope | undefined;
  let activeAttempts = 0;
  const service = fixture(
    () => live,
    async (options) => {
      if (options.mode === 'cached') return { kind: 'unavailable', reason: 'not-observed' };
      activeAttempts++;
      if (activeAttempts === 1) return { kind: 'failed', code: 'upstream-error' };
      live = store.scope('official-runtime-account');
      return available(live, now);
    },
    undefined,
    undefined,
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const failed = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(failed.current.kind, 'failed');
    const placeholder = store.peekScope(unverifiedScopeSource(source, owner));
    assert.ok(placeholder, 'the canonical synthetic scope is persisted');
    assert.equal(failed.target.quotaScopeId, placeholder?.quotaScopeId);

    // The cached projection (including the passive merge) must expose the
    // canonical establishment state so the federation routes establishScope.
    const cached = await quota.read(source, owner, { mode: 'cached' });
    assert.deepEqual(cached.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(cached.lastSnapshot, undefined);

    // Cooldown elapsed; the establish path (no expectedScope, as the node sends
    // for establishScope:true) performs the read once and binds the real scope.
    now += 60_001;
    const established = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(established.current.kind, 'available');
    assert.equal(established.freshness, 'fresh');
    assert.equal(established.target.quotaScopeId, live?.quotaScopeId);
    assert.notEqual(established.target.quotaScopeId, placeholder?.quotaScopeId);
    assert.equal(activeAttempts, 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stale synthetic expectedScope is accepted as establishment instead of fenced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-placeholder-fence-'));
  const store = new QuotaStore(dir);
  let now = initial;
  let live: LocalQuotaScope | undefined;
  let activeAttempts = 0;
  const service = fixture(
    () => live,
    async () => {
      activeAttempts++;
      if (activeAttempts === 1) return { kind: 'failed', code: 'upstream-error' };
      live = store.scope('official-runtime-account');
      return available(live, now);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    await quota.read(source, owner, { mode: 'refresh' });
    const placeholder = store.peekScope(unverifiedScopeSource(source, owner));
    assert.ok(placeholder);
    now += 60_001;
    const result = await quota.read(source, owner, {
      mode: 'refresh',
      expectedScope: placeholder,
    });
    assert.equal(result.current.kind, 'available');
    assert.equal(result.target.quotaScopeId, live?.quotaScopeId);
    assert.equal(activeAttempts, 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart keeps the persisted real scope and the first refresh proves it fresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-restart-scope-'));
  let now = initial;
  let store = new QuotaStore(dir);
  const real = store.scope('runtime', 'account-one');
  let reads = 0;
  let live: LocalQuotaScope | undefined = real;
  const buildService = () =>
    fixture(
      () => live,
      async () => {
        reads++;
        // A restarted runtime re-resolves the account during the first read.
        live = real;
        return available(real, now);
      },
    );
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const firstService = buildService();
  const bindingSource = firstService.quotaBindings()[0].sourceBindingId;
  let quota = new DeviceQuotaService({
    deviceId: 'device',
    service: firstService,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const first = await quota.read(bindingSource, owner, { mode: 'refresh' });
    assert.equal(first.current.kind, 'available');
    assert.equal(first.freshness, 'fresh');
    assert.equal(first.target.quotaScopeId, real.quotaScopeId);
    assert.equal(reads, 1);

    store.close();
    store = new QuotaStore(dir);
    live = undefined;
    quota = new DeviceQuotaService({
      deviceId: 'device',
      service: buildService(),
      store,
      providers: providerReader,
      clock: () => now,
    });

    // In-memory snapshots are gone; the durable record still names the real scope.
    const cached = await quota.read(bindingSource, owner, { mode: 'cached' });
    assert.equal(cached.target.quotaScopeId, real.quotaScopeId);
    assert.ok(cached.lastSnapshot, 'persisted snapshot survives restart');

    now += 60_001;
    const refreshed = await quota.read(bindingSource, owner, {
      mode: 'refresh',
      expectedScope: real,
    });
    assert.equal(refreshed.current.kind, 'available');
    assert.equal(refreshed.freshness, 'fresh');
    assert.equal(refreshed.target.quotaScopeId, real.quotaScopeId);
    assert.equal(reads, 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('established real scope A is fail-closed when the read proves a different scope B', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-reverse-fence-'));
  const store = new QuotaStore(dir);
  let now = initial;
  const scopeA = store.scope('runtime', 'first-account');
  const scopeB = store.scope('runtime', 'second-account');
  let live: LocalQuotaScope = scopeA;
  let switchDuringRead = false;
  const service = fixture(
    () => live,
    async () => {
      if (switchDuringRead) live = scopeB;
      return available(live, now);
    },
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
  });
  try {
    const established = await quota.read(source, owner, { mode: 'refresh' });
    assert.equal(established.current.kind, 'available');
    assert.equal(established.target.quotaScopeId, scopeA.quotaScopeId);

    now += 60_001;
    switchDuringRead = true;
    const rejected = await quota.read(source, owner, {
      mode: 'refresh',
      expectedScope: scopeA,
    });
    assert.deepEqual(rejected.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(rejected.target.quotaScopeId, scopeA.quotaScopeId);
    // The retained snapshot is still A's; B's observation is never accepted.
    assert.equal(rejected.lastSnapshot?.target.quotaScopeId, scopeA.quotaScopeId);

    const cached = await quota.read(source, owner, { mode: 'cached' });
    assert.notEqual(cached.current.kind, 'available');
    assert.equal(cached.lastSnapshot, undefined, 'B has no persisted snapshot');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('QuotaStore enables SQLite WAL journal mode to avoid multi-process write lock contention', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-wal-'));
  const store = new QuotaStore(dir);
  const probe = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
  try {
    const row = probe.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
    assert.equal(String(row.journal_mode ?? '').toLowerCase(), 'wal');
  } finally {
    probe.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('DeviceQuotaService emits sanitized errorCode/stage diagnostics without leaking secrets or URLs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-diag-'));
  const store = new QuotaStore(dir);
  const scope = store.scope('runtime', 'acct-diag');
  const diagnostics: QuotaDiagnosticFields[] = [];
  let mode: 'throw-network' | 'bad-schema' = 'throw-network';
  const service = fixture(
    () => scope,
    async () => {
      if (mode === 'throw-network') {
        const cause = Object.assign(
          new Error('connect ECONNREFUSED https://api.example.test/quota?token=secret-tok-123'),
          { code: 'ECONNREFUSED' },
        );
        throw new TypeError('fetch failed for Bearer sk-secret-9999 user@example.test', { cause });
      }
      return { kind: 'available', snapshot: { bad: true } } as unknown as LocalQuotaReadResult;
    },
    () => {
      throw Object.assign(new Error('SQLITE_BUSY for token=abc'), { errcode: 5 });
    },
    () => 'native',
    true,
  );
  const source = service.quotaBindings()[0].sourceBindingId;
  const owner = { kind: 'runtime', agent: 'codex' } as const;
  let now = initial;
  const quota = new DeviceQuotaService({
    deviceId: 'device',
    service,
    store,
    providers: providerReader,
    clock: () => now,
    diagnostic(fields) {
      diagnostics.push(fields);
    },
  });
  try {
    // 1. Passive read throws nested network error
    await quota.read(source, owner, { mode: 'cached' });
    // 2. Refresh read throws nested network error
    await quota.read(source, owner, { mode: 'refresh' });
    // 3. Refresh read returns malformed payload (schema error)
    now += 60_001;
    mode = 'bad-schema';
    await quota.read(source, owner, { mode: 'refresh' });
    // 4. Attribution read throws SQLite error code
    await quota.attribution(source + '.session-1');

    assert.equal(diagnostics.length, 4);
    assert.equal(diagnostics[0].source, 'codex');
    assert.equal(diagnostics[0].stage, 'passive');
    assert.equal(diagnostics[0].code, 'upstream-error');
    assert.equal(diagnostics[0].errorName, 'TypeError');
    assert.equal(diagnostics[0].errorCode, 'ECONNREFUSED');

    assert.equal(diagnostics[1].source, 'codex');
    assert.equal(diagnostics[1].stage, 'refresh');
    assert.equal(diagnostics[1].code, 'upstream-error');
    assert.equal(diagnostics[1].errorName, 'TypeError');
    assert.equal(diagnostics[1].errorCode, 'ECONNREFUSED');

    assert.equal(diagnostics[2].source, 'codex');
    assert.equal(diagnostics[2].stage, 'refresh');
    assert.equal(diagnostics[2].code, 'protocol-error');
    assert.equal(diagnostics[2].errorCode, 'schema_validation_failed');

    assert.equal(diagnostics[3].source, 'codex');
    assert.equal(diagnostics[3].stage, 'attribution');
    assert.equal(diagnostics[3].code, 'attribution-source-unavailable');
    assert.equal(diagnostics[3].errorCode, 'SQLITE_5');

    const serialized = JSON.stringify(diagnostics);
    assert.doesNotMatch(
      serialized,
      /secret-tok-123|sk-secret-9999|user@example\.test|https:\/\/|isolated\/profile/,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('diagnostics closed-set allowlist maps arbitrary usernames and key-like tokens to unknown in both quota-service and runtime-broker', async () => {
  const { extractSafeQuotaError } = await import('../apps/daemon/src/quota-service.ts');

  const leakyError = Object.assign(new Error('sensitive'), {
    name: 'alice.smith',
    code: 'sk-test-only-0123456789',
  });
  assert.deepEqual(extractSafeQuotaError(leakyError), {
    errorName: 'unknown',
    errorCode: 'unknown',
  });

  const leakyBrokerEvent = sanitizeBrokerDiagnosticEvent({
    stage: 'alice.smith',
    code: 'sk-test-only-0123456789',
    errorName: 'alice.smith',
    errorCode: 'sk-test-only-0123456789',
    reason: 'alice.smith',
    source: 'alice.smith',
    agent: 'sk-test-only-0123456789',
    method: 'alice.smith',
    event: 'sk-test-only-0123456789',
    status: 502,
  });
  assert.deepEqual(leakyBrokerEvent, {
    stage: 'unknown',
    code: 'unknown',
    errorName: 'unknown',
    errorCode: 'unknown',
    reason: 'unknown',
    source: 'unknown',
    agent: 'unknown',
    method: 'unknown',
    event: 'unknown',
    status: 502,
  });
  assert.doesNotMatch(JSON.stringify(leakyBrokerEvent), /alice\.smith|sk-test-only-0123456789/);

  // sourceBindingId carrying a known agent prefix is stripped to the allowlisted agent name only
  assert.deepEqual(
    sanitizeBrokerDiagnosticEvent({
      source: 'codex.secret-profile-hash',
      stage: 'refresh',
      code: 'upstream_timeout',
    }),
    {
      source: 'codex',
      stage: 'refresh',
      code: 'upstream_timeout',
    },
  );
  assert.deepEqual(sanitizeBrokerDiagnosticEvent('alice.smith'), { code: 'unknown' });
  assert.deepEqual(sanitizeBrokerDiagnosticEvent('sk-test-only-0123456789'), { code: 'unknown' });
});

test('runtime-broker diagnostic channel subscription captures ai-pier.codex.quota with strict sanitization', () => {
  const captured: Array<{ channel: string; fields: Record<string, string | number | boolean> }> =
    [];
  const unsubscribe = subscribeRuntimeBrokerDiagnostics((channelName, fields) => {
    captured.push({ channel: channelName, fields });
  });
  try {
    channel('ai-pier.codex.quota').publish({
      stage: 'refresh',
      code: 'rate_limited',
      status: 429,
      retriable: true,
      url: 'https://api.example.test/v1/quota?token=topsecret',
      authorization: 'Bearer eyJhbGciOi',
      email: 'private@example.test',
      message: 'Should never be written to runtime-broker.log',
      error: Object.assign(new Error('sensitive text'), { code: 'ETIMEDOUT' }),
    });
  } finally {
    unsubscribe();
  }
  channel('ai-pier.codex.quota').publish({ code: 'after_unsubscribe' });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].channel, 'ai-pier.codex.quota');
  assert.deepEqual(captured[0].fields, {
    stage: 'refresh',
    code: 'rate_limited',
    status: 429,
    retriable: true,
    errorName: 'Error',
    errorCode: 'ETIMEDOUT',
  });
  const serialized = JSON.stringify(captured);
  assert.doesNotMatch(serialized, /topsecret|eyJhbGciOi|private@example\.test|Should never/);

  assert.deepEqual(sanitizeBrokerDiagnosticEvent('contains spaces & secret=1'), {
    code: 'unknown',
  });
  assert.deepEqual(sanitizeBrokerDiagnosticEvent('upstream_timeout'), {
    code: 'upstream_timeout',
  });
});
