import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { QuotaTarget, QuotaView } from '../packages/core/src/index.ts';
import type {
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PluginQuotaOverviewProvider,
} from '../packages/core/src/plugin.ts';
import {
  registerQuotaCli,
  usageTools,
  type QuotaNodeResponse,
} from '../plugins/usage/src/index.ts';
import { registerQuotaRoutes } from '../plugins/usage/src/quota-routes.ts';

const usageRequire = createRequire(new URL('../plugins/usage/package.json', import.meta.url));
const { Command } = usageRequire('commander') as {
  Command: new () => { parseAsync(argv: string[]): Promise<unknown> };
};

const observedAt = '2026-12-22T02:00:00.000Z';

function sampleTarget(deviceId = 'node-a'): QuotaTarget {
  return {
    deviceId,
    sourceBindingId: 'runtime-a.012345678901234567890123',
    owner: { kind: 'runtime', agent: 'runtime-a' },
    quotaScopeId: 'scope-a',
    accountGeneration: 'gen-a',
  };
}

function sampleView(deviceId = 'node-a'): QuotaView {
  const target = sampleTarget(deviceId);
  return {
    target,
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target,
        label: 'Test Subscription',
        observedAt,
        completeness: 'complete',
        windows: [
          {
            id: 'weekly',
            label: 'Weekly',
            modelMatch: { kind: 'all' },
            metric: { kind: 'percent', remainingPercent: 60, usedPercent: 40 },
            windowSeconds: 7 * 24 * 3600,
            observedAt,
            source: 'active',
          },
        ],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: observedAt,
  };
}

test('registerQuotaRoutes exposes read-only quota overview provider with auth isolation and zero active refresh', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-quota-read-'));
  const rpcMethods: string[] = [];
  let registeredProvider: PluginQuotaOverviewProvider | undefined;

  const device: PierPluginDeviceInfo = {
    id: 'node-a',
    name: 'Node A',
    role: 'node',
    local: false,
    online: true,
    ownerId: 'user-a',
    plugins: [
      {
        id: 'usage',
        version: '1',
        methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
      },
    ],
    capabilities: { pluginCall: true },
  };

  const host = {
    stateDir,
    registerRoutes() {},
    registerQuotaOverviewProvider(provider: PluginQuotaOverviewProvider) {
      registeredProvider = provider;
    },
    captureSubject(req: { userId?: string }) {
      return req?.userId ? { id: req.userId, role: 'user' as const } : undefined;
    },
    getRequestPrincipal(req: { userId?: string }) {
      return req?.userId ? { id: req.userId, role: 'user' as const } : undefined;
    },
    async listDevices() {
      return [device];
    },
    async authorizeResource(req: { userId?: string }) {
      return req?.userId === 'user-a';
    },
    async callDevicePlugin(_deviceId: string, _pluginId: string, method: string) {
      rpcMethods.push(method);
      const res: QuotaNodeResponse = {
        version: 1,
        deviceId: 'node-a',
        sources: ['runtime-a.012345678901234567890123'],
        views: [sampleView('node-a')],
      };
      return res;
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const handle = await registerQuotaRoutes(host);
  try {
    assert.ok(registeredProvider, 'usage plugin must register generic quota overview provider');

    // Authorized caller sees quota via cached/list RPC — NEVER triggers usage.quota.refresh
    const visible = await registeredProvider!({ userId: 'user-a' }, 'node-a');
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.status, 'ready');
    assert.equal(visible[0]?.views.length, 1);
    assert.ok(!rpcMethods.includes('usage.quota.refresh'));

    // Unauthorized caller gets status='hidden' with zero leaked views
    const hidden = await registeredProvider!({ userId: 'user-other' }, 'node-a');
    assert.equal(hidden.length, 1);
    assert.equal(hidden[0]?.status, 'hidden');
    assert.deepEqual(hidden[0]?.views, []);
  } finally {
    await handle.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('pier quota CLI registers top-level command and dispatches read-only GET requests', async () => {
  const requests: Array<{ path: string; method?: string }> = [];
  const outputs: unknown[] = [];
  const program = new Command();
  registerQuotaCli({
    program,
    client: () =>
      ({
        async requestJson(path: string, init?: { method?: string }) {
          requests.push({ path, method: init?.method ?? 'GET' });
          if (path.includes('/sessions/')) {
            return {
              version: 1,
              attribution: {
                sessionId: 's-1',
                deviceId: 'node-a',
                sourceBindingId: 'runtime-a.012345678901234567890123',
                agent: 'runtime-a',
                observedAt,
                channel: 'native',
                nativeMode: 'subscription',
              },
              quotaVisibility: 'hidden',
              canRefresh: false,
            };
          }
          return { version: 1, devices: [] };
        },
      }) as never,
    output: (value) => outputs.push(value),
    config: { port: 4477, state: '/tmp', baseUrl: 'http://127.0.0.1:4477' },
    pluginDataDir: () => '/tmp',
    env: {},
    options: {},
  });

  await program.parseAsync(['node', 'pier', 'quota', '--device', 'node-a', '--json']);
  await program.parseAsync(['node', 'pier', 'quota', 's-1', '--json']);

  assert.deepEqual(requests, [
    { path: '/api/plugins/usage/quota?deviceId=node-a', method: 'GET' },
    { path: '/api/plugins/usage/sessions/s-1/quota', method: 'GET' },
  ]);
  assert.equal(outputs.length, 2);

  // quota_read rejects invalid combination of both sessionId and deviceId
  const quotaTool = usageTools.find((t) => t.name === 'quota_read');
  assert.ok(quotaTool);
  assert.throws(() =>
    quotaTool.handler(
      { sessionId: 's-1', deviceId: 'node-a' },
      {
        access: 'read',
        async request() {
          return {};
        },
      },
    ),
  );
});
