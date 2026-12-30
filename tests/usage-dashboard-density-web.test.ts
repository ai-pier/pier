import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { connection } from '../apps/daemon/src/device-wire.ts';
import type {
  Adapter,
  LocalQuotaReadResult,
  QuotaView,
  QuotaWindow,
} from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => {
  once(event: string, listener: (...args: never[]) => void): void;
  terminate(): void;
};
import { UsageClient, createUsagePlugin } from '../plugins/usage/src/index.ts';
import {
  assertDesktopFirstFold,
  assertMobileFirstFold,
  assertThemeSanity,
  waitForStableFirstFold,
  type FirstFoldMetrics,
} from './helpers/usage-dashboard-geometry.ts';

const root = resolve(import.meta.dirname, '..');
const qaDir = resolve(root, 'dist/usage-density-qa');

function isoOffset(nowMs: number, offsetMs: number): string {
  return new Date(nowMs + offsetMs).toISOString();
}

function makePercentWindow(
  id: string,
  label: string,
  remaining: number,
  nowMs: number,
  resetOffsetMs: number,
): QuotaWindow {
  return {
    id,
    label,
    modelMatch: { kind: 'all' },
    metric: { kind: 'percent', usedPercent: 100 - remaining, remainingPercent: remaining },
    observedAt: isoOffset(nowMs, -3 * 60_000),
    resetsAt: isoOffset(nowMs, resetOffsetMs),
    source: 'active',
  };
}

function makeQuotaAdapter(
  agent: string,
  capabilities: { passive: boolean; active: 'supported' | 'unsupported' | 'experimental' },
  readQuota: () => LocalQuotaReadResult,
  scope?: { quotaScopeId: string; accountGeneration: string },
): Adapter {
  return {
    agent,
    quotaCapabilities: capabilities,
    ...(scope
      ? {
          async quotaScope() {
            return scope;
          },
        }
      : {}),
    async list() {
      return [];
    },
    async lookup(nativeId: string) {
      return {
        nativeId,
        agent,
        title: agent,
        cwd: '/tmp',
        updatedAt: new Date().toISOString(),
      };
    },
    async send() {
      throw new Error('read-only test adapter');
    },
    async read(nativeId: string) {
      return {
        session: {
          nativeId,
          agent,
          title: agent,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
        },
        messages: [],
        access: { mode: 'read-only' as const, reason: 'read-only test adapter' },
      };
    },
    async readQuota() {
      return readQuota();
    },
  };
}

async function connectQuotaPeerNode(
  t: TestContext,
  opts: {
    hubOriginUrl: string;
    pairCode: string;
    name: string;
    views: (deviceId: string) => QuotaView[];
  },
): Promise<{ deviceId: string; close(): void }> {
  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('base64url');
  const pairRes = await fetch(opts.hubOriginUrl + '/api/device-pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: opts.pairCode,
      deviceId,
      name: opts.name,
      token: deviceToken,
    }),
  });
  assert.equal(pairRes.status, 200);
  const { hubId } = (await pairRes.json()) as { hubId: string };

  const wsUrl = opts.hubOriginUrl.replace(/^http/, 'ws') + '/api/device-link';
  let rpc: ReturnType<typeof connection> | undefined;
  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });

  const socket = new WsClient(wsUrl, {
    headers: {
      Authorization: 'Bearer ' + deviceToken,
      'X-Pier-Device': deviceId,
    },
  });
  socket.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
    res.resume();
    socket.terminate();
    readyReject(new Error(`Peer node HTTP ${res.statusCode ?? 0}`));
  });
  socket.once('error', (err: Error) => readyReject(err));
  socket.once('open', () => {
    rpc = connection(socket as never);
    rpc.onRequest('identity', async () => ({
      deviceId,
      hubId,
      version: 1,
      platform: 'linux/x64',
      nodeVersion: 'v24.0.0',
      historyWindows: true,
      plugins: [
        {
          id: 'usage',
          version: '0.1.0',
          methods: [
            'usage.delta',
            'usage.status',
            'usage.summary',
            'usage.quota.list',
            'usage.quota.read',
            'usage.quota.refresh',
          ],
          streams: [],
        },
      ],
      capabilities: { pluginCall: true, quotaRequestTimeout: true },
    }));
    rpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
    rpc.onRequest('plugin.call', async (params: { method?: string }) => {
      if (params.method === 'usage.quota.list') {
        const list = opts.views(deviceId);
        return {
          version: 1,
          deviceId,
          sources: [...new Set(list.map((v) => v.target.sourceBindingId))],
          views: list,
        };
      }
      if (params.method === 'usage.delta') {
        return { records: [], hasMore: false, nextCursor: null };
      }
      if (params.method === 'usage.status') {
        return {
          filesTracked: 1,
          runtimesScanned: ['codex'],
          callsSyncedTotal: 0,
          lastScanAt: new Date().toISOString(),
        };
      }
      return {};
    });
    rpc.onNotification('ready', () => readyResolve());
    rpc.listen();
  });

  const close = () => {
    rpc?.dispose();
    socket.terminate();
  };
  t.after(close);
  await Promise.race([
    readyPromise,
    delay(5_000).then(() => {
      throw new Error(`Peer node ${opts.name} did not become ready`);
    }),
  ]);
  return { deviceId, close };
}

async function seedMultiDayUsageLogs(
  claudeDir: string,
  codexDir: string,
  nowMs: number,
): Promise<void> {
  await mkdir(join(claudeDir, 'projects', 'alpha'), { recursive: true });
  await mkdir(join(codexDir, 'sessions', '2026', '12', '30'), { recursive: true });

  const claudeLines: string[] = [];
  const codexNativeLines: string[] = [
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'session_meta',
      payload: { id: 'codex-native-1', cwd: '/tmp/workspace' },
    }),
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'turn_context',
      payload: { model: 'gpt-5-codex', cwd: '/tmp/workspace' },
    }),
  ];
  const codexRelayLines: string[] = [
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'session_meta',
      payload: { id: 'codex-relay-1', cwd: '/tmp/workspace', model_provider: 'relay-gateway' },
    }),
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'turn_context',
      payload: { model: 'o3-mini', cwd: '/tmp/workspace' },
    }),
  ];

  const codexProxyLines: string[] = [
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'session_meta',
      payload: { id: 'codex-proxy-1', cwd: '/tmp/workspace', model_provider: 'acme-proxy' },
    }),
    JSON.stringify({
      timestamp: isoOffset(nowMs, -10 * 86_400_000),
      type: 'turn_context',
      payload: { model: 'gpt-5-mini', cwd: '/tmp/workspace' },
    }),
  ];

  for (let day = 9; day >= 0; day -= 1) {
    const ts = isoOffset(nowMs, -day * 86_400_000 - 3_600_000);
    const base = 18_000 + ((day * 7) % 5) * 6_000;
    claudeLines.push(
      JSON.stringify({
        type: 'assistant',
        sessionId: `claude-s-${day}`,
        timestamp: ts,
        cwd: '/tmp/workspace',
        message: {
          id: `msg-c-${day}`,
          model: day % 2 === 0 ? 'claude-sonnet-4-5-20250929' : 'claude-opus-4-5-20251101',
          usage: {
            input_tokens: base,
            output_tokens: Math.round(base * 0.25),
            cache_read_input_tokens: Math.round(base * 0.6),
            cache_creation_input_tokens: Math.round(base * 0.1),
          },
        },
      }),
    );
    codexNativeLines.push(
      JSON.stringify({
        timestamp: ts,
        ordinal: 10 - day,
        type: 'token_usage_record',
        payload: {
          session_id: 'codex-native-1',
          response_id: `resp-native-${day}`,
          usage: {
            input_tokens: Math.round(base * 1.15),
            cached_input_tokens: Math.round(base * 0.5),
            cache_write_input_tokens: 0,
            output_tokens: Math.round(base * 0.3),
            reasoning_output_tokens: Math.round(base * 0.08),
            total_tokens: Math.round(base * 1.45),
          },
        },
      }),
    );
    codexRelayLines.push(
      JSON.stringify({
        timestamp: ts,
        ordinal: 10 - day,
        type: 'token_usage_record',
        payload: {
          session_id: 'codex-relay-1',
          response_id: `resp-relay-${day}`,
          usage: {
            input_tokens: Math.round(base * 0.55),
            cached_input_tokens: Math.round(base * 0.25),
            cache_write_input_tokens: 0,
            output_tokens: Math.round(base * 0.15),
            reasoning_output_tokens: 0,
            total_tokens: Math.round(base * 0.7),
          },
        },
      }),
    );
    codexProxyLines.push(
      JSON.stringify({
        timestamp: ts,
        ordinal: 10 - day,
        type: 'token_usage_record',
        payload: {
          session_id: 'codex-proxy-1',
          response_id: `resp-proxy-${day}`,
          usage: {
            input_tokens: Math.round(base * 0.35),
            cached_input_tokens: Math.round(base * 0.1),
            cache_write_input_tokens: 0,
            output_tokens: Math.round(base * 0.1),
            reasoning_output_tokens: 0,
            total_tokens: Math.round(base * 0.45),
          },
        },
      }),
    );
  }
  await writeFile(
    join(claudeDir, 'projects', 'alpha', 'claude-history.jsonl'),
    claudeLines.join('\n') + '\n',
  );
  await writeFile(
    join(codexDir, 'sessions', '2026', '12', '30', 'rollout-codex-native.jsonl'),
    codexNativeLines.join('\n') + '\n',
  );
  await writeFile(
    join(codexDir, 'sessions', '2026', '12', '30', 'rollout-codex-relay.jsonl'),
    codexRelayLines.join('\n') + '\n',
  );
  await writeFile(
    join(codexDir, 'sessions', '2026', '12', '30', 'rollout-codex-proxy.jsonl'),
    codexProxyLines.join('\n') + '\n',
  );
}

test(
  'real-hub four-device four-quadrant usage density E2E and first-fold geometry gates',
  { timeout: 180_000 },
  async (t) => {
    const nowMs = Date.now();
    const workDir = await mkdtemp(join(tmpdir(), 'pier-usage-density-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));
    const hubStateDir = join(workDir, 'hub-state');
    const claudeDir = join(workDir, 'claude-logs');
    const codexDir = join(workDir, 'codex-logs');
    await seedMultiDayUsageLogs(claudeDir, codexDir, nowMs);

    const agyScope = { quotaScopeId: 'scope-agy-d1', accountGeneration: 'gen-agy-1' };
    const agyAdapter = makeQuotaAdapter(
      'agy-app',
      { passive: true, active: 'supported' },
      () => ({
        kind: 'available',
        snapshot: {
          version: 1,
          scope: agyScope,
          label: 'Agy App',
          observedAt: isoOffset(nowMs, -3 * 60_000),
          completeness: 'complete',
          plan: { id: 'pro', label: 'Pro' },
          windows: [
            makePercentWindow('gemini-week', 'Gemini · Weekly', 62, nowMs, 2 * 86_400_000),
            makePercentWindow('gemini-5h', 'Gemini · 5h', 88, nowMs, 3 * 3_600_000),
            makePercentWindow('claude-week', 'Claude · Weekly', 24, nowMs, 4 * 86_400_000),
            makePercentWindow('gpt-week', 'GPT · Weekly', 8, nowMs, 20 * 3_600_000),
          ],
        },
      }),
      agyScope,
    );

    const codexScope = { quotaScopeId: 'scope-codex-d1', accountGeneration: 'gen-codex-1' };
    const codexAdapter = makeQuotaAdapter(
      'codex',
      { passive: true, active: 'supported' },
      () => ({
        kind: 'available',
        snapshot: {
          version: 1,
          scope: codexScope,
          label: 'Codex',
          observedAt: isoOffset(nowMs, -11 * 60_000),
          completeness: 'complete',
          extraUsage: {
            enabled: false,
            metric: { kind: 'amount', remaining: '0', unit: 'credits' },
          },
          windows: [
            makePercentWindow('cx-5h', '5h window', 91, nowMs, 2 * 3_600_000),
            makePercentWindow('cx-7d', '7d window', 99, nowMs, 4 * 86_400_000),
          ],
        },
      }),
      codexScope,
    );

    const relayAdapter = makeQuotaAdapter('relay', { passive: false, active: 'supported' }, () => ({
      kind: 'unavailable',
      reason: 'scope-unverified',
    }));

    const claudeAdapter = makeQuotaAdapter(
      'claude',
      { passive: false, active: 'supported' },
      () => ({ kind: 'unavailable', reason: 'scope-unverified' }),
    );

    const quietBindings = Array.from({ length: 32 }, (_, idx) => {
      const slug = `chan-${String(idx + 1).padStart(2, '0')}`;
      return {
        adapter: makeQuotaAdapter(slug, { passive: false, active: 'unsupported' }, () => ({
          kind: 'unavailable',
          reason: 'unsupported',
        })),
        source: join(workDir, slug),
        label: `Channel ${idx + 1}`,
      };
    });

    const plugin = createUsagePlugin({
      pollIntervalMs: 0,
      remoteSyncIntervalMs: 0,
      disableStartupScan: true,
      disableAutoDiscovery: true,
      debounceMs: 600_000,
      runtimeRoots: [
        {
          agent: 'claude',
          label: 'Claude Code',
          rootDir: claudeDir,
          sourcePrefix: 'claude',
          identityNamespace: 'claude',
        },
        {
          agent: 'codex',
          label: 'Codex',
          rootDir: codexDir,
          sourcePrefix: 'codex',
          identityNamespace: 'codex',
        },
      ],
    });

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'n37-202-155',
      webRoot: resolve(root, 'apps/web/dist'),
      bindings: [
        { adapter: agyAdapter, source: join(workDir, 'agy'), label: 'Agy App' },
        { adapter: codexAdapter, source: codexDir, label: 'Codex' },
        { adapter: relayAdapter, source: join(workDir, 'relay'), label: 'Relay' },
        { adapter: claudeAdapter, source: claudeDir, label: 'Claude Code' },
        ...quietBindings,
      ],
      plugins: [plugin],
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    assert.ok(!hubUrl.includes(':4477'), `Test hub must never bind :4477, got ${hubUrl}`);

    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const usageApi = new UsageClient(hubApi);

    // Pair 3 additional devices: D2 MacBook-Pro, D3 Linux-GPU-Node, D4 Offline-Mini
    const pair2 = await hub.issuePairCode({ origin: hubUrl });
    const d2 = await connectQuotaPeerNode(t, {
      hubOriginUrl: hubUrl,
      pairCode: pair2.code,
      name: 'MacBook-Pro',
      views: (deviceId) => [
        {
          target: {
            deviceId,
            sourceBindingId: 'codex.111122223333444455556666',
            owner: { kind: 'runtime', agent: 'codex' },
            quotaScopeId: 'scope-d2-codex',
            accountGeneration: 'gen-d2-1',
          },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId,
                sourceBindingId: 'codex.111122223333444455556666',
                owner: { kind: 'runtime', agent: 'codex' },
                quotaScopeId: 'scope-d2-codex',
                accountGeneration: 'gen-d2-1',
              },
              label: 'Codex',
              observedAt: isoOffset(nowMs, -5 * 60_000),
              completeness: 'complete',
              windows: [
                makePercentWindow('d2-5h', '5h window', 72, nowMs, 2 * 3_600_000),
                makePercentWindow('d2-7d', '7d window', 84, nowMs, 5 * 86_400_000),
              ],
            },
          },
          capabilities: { active: 'supported', passive: false },
          freshness: 'fresh',
          connectivity: 'online',
        },
      ],
    });

    const pair3 = await hub.issuePairCode({ origin: hubUrl });
    await connectQuotaPeerNode(t, {
      hubOriginUrl: hubUrl,
      pairCode: pair3.code,
      name: 'Linux-GPU-Node',
      views: (deviceId) => [
        {
          target: {
            deviceId,
            sourceBindingId: 'agy-app.aaaa22223333444455556666',
            owner: { kind: 'runtime', agent: 'agy-app' },
            quotaScopeId: 'scope-d3-agy',
            accountGeneration: 'gen-d3-1',
          },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId,
                sourceBindingId: 'agy-app.aaaa22223333444455556666',
                owner: { kind: 'runtime', agent: 'agy-app' },
                quotaScopeId: 'scope-d3-agy',
                accountGeneration: 'gen-d3-1',
              },
              label: 'Agy App',
              observedAt: isoOffset(nowMs, -6 * 60_000),
              completeness: 'complete',
              windows: [makePercentWindow('d3-w1', 'Gemini · Weekly', 55, nowMs, 3 * 86_400_000)],
            },
          },
          capabilities: { active: 'supported', passive: false },
          freshness: 'fresh',
          connectivity: 'online',
        },
      ],
    });

    const pair4 = await hub.issuePairCode({ origin: hubUrl });
    const d4 = await connectQuotaPeerNode(t, {
      hubOriginUrl: hubUrl,
      pairCode: pair4.code,
      name: 'Offline-Mini',
      views: () => [],
    });
    // Disconnect D4 so it presents as an offline device
    d4.close();
    await delay(150);

    // Scan local usage logs so KPI, trend chart, and distribution have real data
    await usageApi.rescan({ full: true });
    // Trigger initial quota snapshot read on Hub for D1's available adapters
    await hubApi.requestJson('/api/plugins/usage/quota');

    await mkdir(qaDir, { recursive: true });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const quadrants: Array<{
      id: string;
      width: number;
      height: number;
      theme: 'light' | 'dark';
      file: string;
    }> = [
      {
        id: 'Q1',
        width: 1440,
        height: 900,
        theme: 'light',
        file: 'desktop-1440-light-first-fold.png',
      },
      {
        id: 'Q2',
        width: 1440,
        height: 900,
        theme: 'dark',
        file: 'desktop-1440-dark-first-fold.png',
      },
      {
        id: 'Q3',
        width: 390,
        height: 844,
        theme: 'light',
        file: 'mobile-390-light-first-fold.png',
      },
      {
        id: 'Q4',
        width: 390,
        height: 844,
        theme: 'dark',
        file: 'mobile-390-dark-first-fold.png',
      },
    ];

    const allMetrics: Record<string, FirstFoldMetrics> = {};

    for (const q of quadrants) {
      const context = await browser.newContext({
        viewport: { width: q.width, height: q.height },
        hasTouch: q.width === 390,
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      try {
        await page.addInitScript((mode: string) => {
          localStorage.setItem('ai-pier.theme', mode);
          localStorage.setItem('ai-pier.locale', 'zh');
        }, q.theme);

        await page.goto(`${hubUrl}/#token=${encodeURIComponent(hub.masterToken)}`);
        if (q.width < 760) {
          await page.getByTestId('mobile-tab-more').waitFor({ state: 'visible', timeout: 15_000 });
          await page.getByTestId('mobile-tab-more').click();
          await page.getByTestId('mobile-more-page').waitFor({ state: 'visible', timeout: 15_000 });
          const mobileTab = page
            .locator('[data-testid="mobile-more-page"] [data-workspace-view-tab="dashboard"]')
            .first();
          await mobileTab.waitFor({ state: 'visible', timeout: 15_000 });
          await mobileTab.click();
        } else {
          const moreTrigger = page.locator('[data-testid="nav-more-views-trigger"]');
          await moreTrigger.waitFor({ state: 'visible', timeout: 15_000 });
          await moreTrigger.click();
          const navTab = page
            .locator('[data-testid="nav-more-views-menu"] [data-workspace-view-tab="dashboard"]')
            .first();
          await navTab.waitFor({ state: 'visible', timeout: 15_000 });
          await navTab.click();
        }

        await waitForStableFirstFold(page);
        await page
          .getByTestId('quota-window-percent')
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });

        // Codex disabled extraUsage must not render an extra summary row on primary surface
        assert.equal(await page.getByTestId('quota-extra-summary').count(), 0);

        const metrics =
          q.width >= 1024
            ? await assertDesktopFirstFold(page, {
                theme: q.theme,
                deviceCount: 4,
                expectedCurrentCards: 2,
                expectedAttentionCount: 2,
                expectedQuietCount: 32,
              })
            : await assertMobileFirstFold(page, {
                theme: q.theme,
                deviceCount: 4,
              });
        await assertThemeSanity(page, q.theme);

        allMetrics[q.id] = metrics;

        await page.screenshot({
          path: resolve(qaDir, q.file),
          fullPage: false,
          animations: 'disabled',
        });
        await writeFile(
          resolve(qaDir, `${q.id.toLowerCase()}-geometry.json`),
          JSON.stringify({ ...metrics, consoleErrors, pageErrors }, null, 2) + '\n',
        );

        // Verify device switching isolation on Q1 desktop light
        if (q.id === 'Q1') {
          const totalBefore = await page.getByTestId('kpi-total-tokens').innerText();
          await page.locator(`[data-quota-device="${d2.deviceId}"]`).click();
          await page.waitForFunction(
            (id: string) =>
              document
                .querySelector('[data-testid="quota-device-panel"]')
                ?.getAttribute('data-device-id') === id,
            d2.deviceId,
          );
          assert.equal(await page.getByTestId('quota-device-panel').count(), 1);
          assert.equal(await page.getByTestId('pier-quota-card').count(), 1);
          const totalAfter = await page.getByTestId('kpi-total-tokens').innerText();
          assert.equal(
            totalAfter,
            totalBefore,
            'Switching quota device must not alter all-device token totals',
          );

          // Switch to offline device D4
          await page.locator(`[data-quota-device="${d4.deviceId}"]`).click();
          await page.waitForFunction(
            (id: string) =>
              document
                .querySelector('[data-testid="quota-device-panel"]')
                ?.getAttribute('data-device-id') === id,
            d4.deviceId,
          );
          assert.equal(await page.getByTestId('pier-quota-card').count(), 0);

          // Switch back to D1 and verify expanding 32 quiet channels
          await page.locator('[data-quota-device]').first().click();
          await page.getByTestId('quota-other-toggle').click();
          await page.getByTestId('quota-other-row').first().waitFor({ state: 'visible' });
          assert.equal(await page.getByTestId('quota-other-row').count(), 32);
        }

        assert.deepEqual(pageErrors, [], `${q.id} pageErrors: ${pageErrors.join('; ')}`);
        assert.deepEqual(consoleErrors, [], `${q.id} consoleErrors: ${consoleErrors.join('; ')}`);
      } finally {
        await context.close();
      }
    }

    for (const q of quadrants) {
      const info = await stat(resolve(qaDir, q.file));
      assert.ok(info.size > 15_000, `${q.file} must be a non-empty real screenshot`);
    }
  },
);
