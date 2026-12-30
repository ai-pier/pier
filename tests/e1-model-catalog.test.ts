import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type Page, type Request } from 'playwright';
import {
  PierError,
  nativeProviderId,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
  type SessionTurnFailure,
} from '../packages/core/src/index.ts';
import { validateTargetModelSubmission } from '../apps/web/src/target-model-settings.ts';
import { resolveValidatedForkSettings } from '../apps/web/src/execution-labels.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileCompose } from './helpers/mobile-nav.ts';

const QUADRANTS = [
  { name: 'desktop-light', width: 1440, height: 900, theme: 'light' as const },
  { name: 'desktop-dark', width: 1440, height: 900, theme: 'dark' as const },
  { name: 'mobile-light', width: 390, height: 844, theme: 'light' as const },
  { name: 'mobile-dark', width: 390, height: 844, theme: 'dark' as const },
];

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for E1 catalog fixture');
}

async function openPage(browser: Browser, q: (typeof QUADRANTS)[number], token: string) {
  const context = await browser.newContext({
    viewport: { width: q.width, height: q.height },
    colorScheme: q.theme,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource:')) {
      errors.push(`console:${msg.text()}`);
    }
  });
  await page.addInitScript(
    ({ tok, theme }) => {
      sessionStorage.setItem('ai-pier.token', tok);
      localStorage.setItem('ai-pier.theme', theme);
    },
    { tok: token, theme: q.theme },
  );
  return { context, page, errors };
}

async function assertCleanLayout(page: Page, label: string, errors: string[]) {
  const m = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  assert.ok(m.sw <= m.cw + 1, `${label}: horizontal overflow ${m.sw} > ${m.cw}`);
  assert.deepEqual(errors, [], `${label}: unexpected console/page errors`);
}

function isSessionCreateRequest(r: Request): boolean {
  if (r.method() !== 'POST') return false;
  if (r.url().endsWith('/api/sessions')) return true;
  if (!r.url().endsWith('/api/agent-tools')) return false;
  const body = r.postDataJSON() as { tool?: string } | null;
  return body?.tool === 'workspace_session_create';
}

function extractCreateBody<T>(r: Request): T {
  const raw = r.postDataJSON() as { args?: T } & T;
  return r.url().endsWith('/api/agent-tools') ? (raw.args as T) : raw;
}

async function gotoSession(page: Page, address: string, sessionId: string, expectedMsg: string) {
  await page.goto(`${address}/#session=${encodeURIComponent(sessionId)}`);
  await page.waitForFunction(
    (snippet) => (document.body.textContent ?? '').includes(snippet),
    expectedMsg,
    { timeout: 15_000 },
  );
}

type TierMode = 'full' | 'revoke-ultrafast' | 'revoke-high-effort' | 'no-tiers';

async function createCatalogFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-e1-catalog-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const cwd = join(root, 'work');
  for (const d of [hubDir, nodeDir]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
    await chmod(d, 0o700);
  }
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const created: Array<{ agent: string; settings?: ReplySettings; requestId?: string }> = [];
  const forked: Array<{
    agent: string;
    sourceId: string;
    settings?: ReplySettings;
    requestId?: string;
  }> = [];
  const remoteCreated: Array<{ agent: string; settings?: ReplySettings; requestId?: string }> = [];
  const slowWaiters: Array<() => void> = [];
  let channelBRemovedLegacy = false;
  let channelBRefreshCount = 0;
  let tierMode: TierMode = 'full';
  let nativeTiered = false;

  const tierModels = () => {
    if (tierMode === 'revoke-ultrafast') {
      return [
        {
          id: 'model-tier',
          name: 'Model Tier',
          efforts: [
            { id: 'medium', description: '' },
            { id: 'high', description: '' },
          ],
          defaultEffort: 'medium',
          serviceTiers: [{ id: 'fast', name: 'fast' }],
          defaultServiceTier: 'fast',
        },
        {
          id: 'model-tier-only',
          name: 'Model Tier Only',
          efforts: [],
          serviceTiers: [{ id: 'fast', name: 'fast' }],
          defaultServiceTier: 'fast',
        },
      ];
    }
    if (tierMode === 'revoke-high-effort') {
      return [
        {
          id: 'model-tier',
          name: 'Model Tier',
          efforts: [{ id: 'medium', description: '' }],
          defaultEffort: 'medium',
          serviceTiers: [
            { id: 'fast', name: 'fast' },
            { id: 'ultrafast', name: 'ultrafast' },
          ],
          defaultServiceTier: 'fast',
        },
      ];
    }
    if (tierMode === 'no-tiers') return [{ id: 'model-plain', name: 'Model Plain', efforts: [] }];
    return [
      {
        id: 'model-tier',
        name: 'Model Tier',
        efforts: [
          { id: 'medium', description: '' },
          { id: 'high', description: '' },
        ],
        defaultEffort: 'medium',
        serviceTiers: [
          { id: 'fast', name: 'fast' },
          { id: 'ultrafast', name: 'ultrafast' },
          { id: 'future-speed', name: 'Future Speed' },
        ],
        defaultServiceTier: 'fast',
      },
      {
        id: 'model-tier-only',
        name: 'Model Tier Only',
        efforts: [],
        serviceTiers: [
          { id: 'fast', name: 'fast' },
          { id: 'ultrafast', name: 'ultrafast' },
          { id: 'future-speed', name: 'Future Speed' },
        ],
      },
    ];
  };

  const registerProviders = (store: ProviderStore) => {
    store.registerExtension('e1-catalog-ext', {
      providers: [
        {
          id: 'proxy-with-default',
          label: 'Proxy With Default',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19821/v1',
          agents: ['codex'],
          listModels: async () => [
            { id: 'def-m1', name: 'Default M1', efforts: [] },
            { id: 'def-m2', name: 'Default M2', efforts: [] },
          ],
        },
        {
          id: 'proxy-no-default',
          label: 'Proxy No Default',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19822/v1',
          agents: ['codex'],
          listModels: async () => [
            { id: 'nodef-m1', name: 'NoDef M1', efforts: [] },
            { id: 'nodef-m2', name: 'NoDef M2', efforts: [] },
          ],
        },
        {
          id: 'proxy-empty',
          label: 'Proxy Empty',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19823/v1',
          agents: ['codex'],
          listModels: async () => [],
        },
        {
          id: 'proxy-fail',
          label: 'Proxy Fail',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19824/v1',
          agents: ['codex'],
          listModels: async () => {
            throw new PierError('upstream_unavailable', 'Catalog offline', 502);
          },
        },
        {
          id: 'proxy-slow-a',
          label: 'Channel A Slow',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19825/v1',
          agents: ['codex'],
          listModels: async () => {
            await new Promise<void>((r) => slowWaiters.push(r));
            return [{ id: 'a-slow-model', name: 'A Slow Model', efforts: [] }];
          },
        },
        {
          id: 'proxy-b',
          label: 'Channel B Live',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19826/v1',
          agents: ['codex'],
          listModels: async (opts) => {
            if (opts?.refresh) channelBRefreshCount += 1;
            return channelBRemovedLegacy
              ? [{ id: 'b-current', name: 'B Current', efforts: [] }]
              : [
                  { id: 'b-current', name: 'B Current', efforts: [] },
                  { id: 'b-legacy', name: 'B Legacy', efforts: [] },
                ];
          },
        },
        {
          id: 'proxy-tier',
          label: 'Proxy Tier',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19827/v1',
          agents: ['codex', 'claude'],
          listModels: async () => tierModels(),
        },
        {
          id: 'proxy-tier-only',
          label: 'Proxy Tier Only',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19828/v1',
          agents: ['codex', 'claude'],
          listModels: async () =>
            tierMode === 'revoke-ultrafast'
              ? [
                  {
                    id: 'model-tier-only',
                    name: 'Model Tier Only',
                    efforts: [],
                    serviceTiers: [{ id: 'fast', name: 'fast' }],
                    defaultServiceTier: 'fast',
                  },
                ]
              : [
                  {
                    id: 'model-tier-only',
                    name: 'Model Tier Only',
                    efforts: [],
                    serviceTiers: [
                      { id: 'fast', name: 'fast' },
                      { id: 'ultrafast', name: 'ultrafast' },
                    ],
                    defaultServiceTier: 'fast',
                  },
                ],
        },
      ],
    });
  };

  const failures = new Map<string, SessionTurnFailure>([
    ['failed-local', { kind: 'quota_exhausted', detail: 'Quota exhausted', retryable: false }],
    ['failed-remote', { kind: 'rate_limited', detail: 'Rate limited', retryable: true }],
  ]);

  const makeAdapter = (opts: {
    agent: 'codex' | 'claude';
    sessions: Map<string, NativeSession>;
    createdLog: typeof created;
    forkedLog: typeof forked;
    forkRequiresPrompt: boolean;
  }): Adapter => ({
    agent: opts.agent,
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    forkRequiresPrompt: opts.forkRequiresPrompt,
    list: async () => [...opts.sessions.values()],
    lookup: async (id) => {
      const s = opts.sessions.get(id);
      if (!s) throw new PierError('session_not_found', 'missing', 404);
      return s;
    },
    read: async (id) => {
      const s = opts.sessions.get(id);
      if (!s) throw new PierError('session_not_found', 'missing', 404);
      const failure = failures.get(id);
      return {
        session: s,
        ...(failure && { lastFailure: failure }),
        messages: [{ id: 'u1', role: 'user', text: `Seed prompt ${id}` }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        forkRequiresPrompt: opts.forkRequiresPrompt,
      };
    },
    createModels: async () =>
      nativeTiered
        ? {
            controls: { model: true, effort: true, serviceTier: true },
            current: { model: 'model-tier' },
            models: tierModels(),
          }
        : {
            controls: { model: true, effort: true, serviceTier: true },
            current: { model: 'native-m1' },
            models: [{ id: 'native-m1', name: 'Native M1', isDefault: true, efforts: [] }],
          },
    replyModels: async () => ({
      controls: { model: true, effort: true, serviceTier: true },
      current: { model: 'native-m1' },
      models: [{ id: 'native-m1', name: 'Native M1', isDefault: true, efforts: [] }],
    }),
    permissionModes: async () => [
      { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
    ],
    create: async (dir, _text, _images, settings, creation) => {
      opts.createdLog.push({ agent: opts.agent, settings, requestId: creation?.requestId });
      const nativeId = `${opts.agent}-c-${opts.createdLog.length}`;
      opts.sessions.set(nativeId, {
        nativeId,
        title: nativeId,
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `t-c-${opts.createdLog.length}` };
    },
    send: async (id) => ({ nativeId: id, turnId: 't-s' }),
    fork: async (sourceId, forkOptions) => {
      opts.forkedLog.push({
        agent: opts.agent,
        sourceId,
        settings: forkOptions.settings,
        requestId: forkOptions.requestId,
      });
      const nativeId = `${opts.agent}-f-${opts.forkedLog.length}`;
      opts.sessions.set(nativeId, {
        nativeId,
        title: nativeId,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `t-f-${opts.forkedLog.length}` };
    },
  });

  const localCodex = new Map<string, NativeSession>([
    [
      'failed-local',
      {
        nativeId: 'failed-local',
        title: 'Failed Local Session',
        cwd,
        updatedAt: '2026-12-30T01:00:00.000Z',
        activity: { state: 'failed' },
      },
    ],
    [
      'fork-local',
      {
        nativeId: 'fork-local',
        title: 'Fork Local Session',
        cwd,
        updatedAt: '2026-12-30T01:05:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const localPromptReq = new Map<string, NativeSession>([
    [
      'fork-prompt-req',
      {
        nativeId: 'fork-prompt-req',
        title: 'Composer Fork Source',
        cwd,
        updatedAt: '2026-12-30T01:06:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const remoteCodex = new Map<string, NativeSession>([
    [
      'failed-remote',
      {
        nativeId: 'failed-remote',
        title: 'Failed Remote Session',
        cwd,
        updatedAt: '2026-12-30T01:07:00.000Z',
        activity: { state: 'failed' },
      },
    ],
  ]);

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const hubProviders = new ProviderStore(join(hubDir, 'providers'), {});
  registerProviders(hubProviders);
  const hubService = new FederatedService(
    [
      {
        adapter: makeAdapter({
          agent: 'codex',
          sessions: localCodex,
          createdLog: created,
          forkedLog: forked,
          forkRequiresPrompt: false,
        }),
        source: join(hubDir, 'src-codex'),
        label: 'Codex',
      },
      {
        adapter: makeAdapter({
          agent: 'claude',
          sessions: localPromptReq,
          createdLog: created,
          forkedLog: forked,
          forkRequiresPrompt: true,
        }),
        source: join(hubDir, 'src-claude'),
        label: 'Claude',
      },
    ],
    () => true,
    hub,
    hubJournal,
  );
  const hubNode = new DeviceNode(hubStore, hubService, hubJournal, hubProviders);
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    providers: hubProviders,
    hub,
    node: hubNode,
    webRoot: resolve('apps/web/dist'),
  });
  const address = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  await hubNode.start();

  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'RemoteNode');
  const nodeHub = new DeviceHub(nodeStore);
  const nodeProviders = new ProviderStore(join(nodeDir, 'providers'), {});
  registerProviders(nodeProviders);
  const nodeService = new FederatedService(
    [
      {
        adapter: makeAdapter({
          agent: 'codex',
          sessions: remoteCodex,
          createdLog: remoteCreated,
          forkedLog: [],
          forkRequiresPrompt: false,
        }),
        source: join(nodeDir, 'src-codex'),
        label: 'Codex',
      },
    ],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal, nodeProviders);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    providers: nodeProviders,
    hub: nodeHub,
    node: nodeClient,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await nodeClient.start();

  t.after(async () => {
    while (slowWaiters.length) slowWaiters.shift()!();
    await nodeClient.close();
    await hubNode.close();
    await nodeServer.close();
    await hubServer.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await nodeProviders.close();
    await hubProviders.close();
  });

  const client = new PierClient({ baseUrl: address, token: hubJournal.token });
  const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
  const { link } = await client.deviceInvitation(address);
  await nodeApi.joinDevice(link);
  const remoteDeviceId = nodeStore.id;
  await waitFor(() => hub.online(remoteDeviceId));
  await waitFor(async () =>
    (await client.list()).sessions.some((s) => s.nativeId === 'failed-remote'),
  );
  const listed = (await client.list()).sessions;
  const find = (n: string) => listed.find((s) => s.nativeId === n)!.id;

  return {
    address,
    token: hubJournal.token,
    cwd,
    failedLocalId: find('failed-local'),
    forkLocalId: find('fork-local'),
    forkPromptReqId: find('fork-prompt-req'),
    failedRemoteId: find('failed-remote'),
    created,
    forked,
    remoteCreated,
    releaseSlowA: () => {
      while (slowWaiters.length) slowWaiters.shift()!();
    },
    setChannelBRemovedLegacy: (v: boolean) => {
      channelBRemovedLegacy = v;
    },
    setTierMode: (m: TierMode) => {
      tierMode = m;
    },
    setNativeTiered: (v: boolean) => {
      nativeTiered = v;
    },
    invalidateTierCache: () => {
      hubProviders.notifyProvidersChanged('proxy-tier');
      hubProviders.notifyProvidersChanged('proxy-tier-only');
      nodeProviders.notifyProvidersChanged('proxy-tier');
      nodeProviders.notifyProvidersChanged('proxy-tier-only');
    },
    getChannelBRefreshCount: () => channelBRefreshCount,
  };
}

test(
  'E1-04: Proxy without defaultModel across default/no-default/empty/failed catalogs on Create, Fork, and Continue without cross-channel inheritance',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    await page.route('**/api/providers/proxy-no-default/models*', async (route) => {
      const resp = await route.fetch();
      const data = (await resp.json()) as ReplyModels;
      const stripped: ReplyModels = {
        ...data,
        models: data.models.map(({ isDefault: _drop, ...rest }) => rest),
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(stripped),
      });
    });

    // 1. Continue entrypoint
    await gotoSession(page, fx.address, fx.failedLocalId, 'Seed prompt failed-local');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const contDialog = page.getByTestId('continue-session-dialog');
    await contDialog.waitFor({ state: 'visible' });

    await contDialog.getByTestId('continue-channel-codex-proxy-with-default').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'Default M1',
      ),
    );
    await contDialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Default M2' }).click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'Default M2',
      ),
    );

    await contDialog.getByTestId('continue-channel-codex-proxy-no-default').click();
    const noDefStatus = contDialog.getByTestId('continue-proxy-model-status');
    await noDefStatus.waitFor({ state: 'visible' });
    assert.equal(await contDialog.getByTestId('continue-confirm-btn').isDisabled(), true);
    assert.equal(
      (await contDialog.getByTestId('continue-model-picker').textContent())?.includes('Default M2'),
      false,
    );
    const noDefMsg = (await noDefStatus.textContent()) ?? '';
    assert.equal(
      noDefMsg.includes('未返回可用模型'),
      false,
      `non-empty no-default catalog must not claim empty: ${noDefMsg}`,
    );

    await contDialog.getByTestId('continue-channel-codex-proxy-empty').click();
    await contDialog.getByTestId('continue-proxy-model-status').waitFor({ state: 'visible' });
    assert.equal(await contDialog.getByTestId('continue-confirm-btn').isDisabled(), true);
    await contDialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.getByLabel('搜索模型').fill('manual-keep-e1');
    await page.getByLabel('搜索模型').press('Enter');
    assert.equal(await contDialog.getByTestId('continue-confirm-btn').isDisabled(), false);

    await contDialog.getByTestId('continue-channel-codex-proxy-fail').click();
    await contDialog.getByTestId('continue-proxy-model-status').waitFor({ state: 'visible' });
    assert.equal(await contDialog.getByTestId('continue-confirm-btn').isDisabled(), true);
    assert.equal(
      (await contDialog.getByTestId('continue-model-picker').textContent())?.includes(
        'manual-keep-e1',
      ),
      false,
    );
    await page.keyboard.press('Escape');

    // 2. Fork entrypoint
    await gotoSession(page, fx.address, fx.forkLocalId, 'Seed prompt fork-local');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-no-default').click();
    const forkDialog = page.getByTestId('fork-provider-dialog');
    await forkDialog.waitFor({ state: 'visible' });
    await forkDialog.getByTestId('fork-proxy-model-status').waitFor({ state: 'visible' });
    assert.equal(await forkDialog.getByTestId('fork-confirm-btn').isDisabled(), true);
    await forkDialog.getByTestId('fork-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'NoDef M2' }).click();
    assert.equal(await forkDialog.getByTestId('fork-confirm-btn').isDisabled(), false);
    const [forkReq, forkRes] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
      page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
      forkDialog.getByTestId('fork-confirm-btn').click(),
    ]);
    assert.equal(forkRes.status(), 200);
    assert.equal(
      (forkReq.postDataJSON() as { settings?: ReplySettings }).settings?.model,
      'nodef-m2',
    );

    // 3. Creation entrypoint
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-with-default').click();
    await page.getByRole('button', { name: 'Default M2' }).click();
    await page.getByTestId('provider-option-proxy-no-default').click();
    await page.keyboard.press('Escape');
    await page.getByTestId('new-session-proxy-model-status').waitFor({ state: 'visible' });
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type('Should stay blocked');
    assert.equal(await page.getByTestId('home-send').isDisabled(), true);
    assert.equal(
      ((await page.getByTestId('new-session-exec-trigger').textContent()) ?? '').includes(
        'Default M2',
      ),
      false,
    );

    await assertCleanLayout(page, 'E1-04', errors);
    await context.close();
  },
);

test(
  'E1-05: Slow channel A in-flight switch to B, refresh B removing legacy model, release A -> B cache/selection isolated and offlined selection shows explicit feedback',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    await gotoSession(page, fx.address, fx.failedRemoteId, 'Seed prompt failed-remote');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const dialog = page.getByTestId('continue-session-dialog');
    await dialog.waitFor({ state: 'visible' });

    await dialog.getByTestId('continue-channel-codex-proxy-slow-a').click();
    await dialog.getByTestId('continue-proxy-model-status').waitFor({ state: 'visible' });
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.locator('button.model-catalog-refresh').click();
    await page.keyboard.press('Escape');

    await dialog.getByTestId('continue-channel-codex-proxy-b').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'B Current',
      ),
    );
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'B Legacy' }).click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'B Legacy',
      ),
    );

    fx.setChannelBRemovedLegacy(true);
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    const prevRefreshes = fx.getChannelBRefreshCount();
    const bRefresh = page.locator('button.model-catalog-refresh');
    assert.equal(
      await bRefresh.getAttribute('aria-busy'),
      'false',
      'A slow refresh must not block B refresh button',
    );
    await bRefresh.click();
    await waitFor(() => fx.getChannelBRefreshCount() > prevRefreshes);
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );

    fx.releaseSlowA();
    await page.waitForTimeout(180);

    assert.equal(
      await page.getByRole('button', { name: 'B Current' }).getAttribute('aria-pressed'),
      'false',
      'b-current must NOT silently become selected when user chose b-legacy',
    );
    await page.keyboard.press('Escape');
    const pickerText = (await dialog.getByTestId('continue-model-picker').textContent()) ?? '';
    assert.ok(pickerText.includes('b-legacy') && !pickerText.includes('A Slow'));
    await dialog
      .getByTestId('continue-unlisted-model-hint')
      .waitFor({ state: 'visible', timeout: 5_000 });

    const bCacheOk = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(
        (k) => k.startsWith('pier:model-catalog:v3:') && k.includes('"proxy-b"'),
      );
      if (!key) return false;
      const ids = (
        (JSON.parse(localStorage.getItem(key) ?? '{}') as { models?: Array<{ id: string }> })
          .models ?? []
      ).map((m) => m.id);
      return ids.length === 1 && ids[0] === 'b-current';
    });
    assert.equal(bCacheOk, true, 'B cache must hold only b-current');

    const [req, res] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      dialog.getByTestId('continue-confirm-btn').click(),
    ]);
    assert.equal(res.status(), 200);
    const submitted = extractCreateBody<{ settings?: ReplySettings }>(req).settings;
    assert.equal(submitted?.provider, 'proxy-b');
    assert.equal(submitted?.model, 'b-legacy');

    await assertCleanLayout(page, 'E1-05', errors);
    await context.close();
  },
);

test(
  'E1-06: Direct Fork, Armed Composer Fork, and Continue preserve model/effort/serviceTier (ultrafast, dynamic tier, no-effort model) across 4 quadrants and fail closed with 0 writes when revoked',
  { timeout: 150_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    // 1. 4-quadrant UI verification with dynamic tier + no-effort model
    for (const q of QUADRANTS) {
      const { context, page, errors } = await openPage(browser, q, fx.token);
      await gotoSession(page, fx.address, fx.forkLocalId, 'Seed prompt fork-local');
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByTestId('provider-option-proxy-tier').click();
      const dialog = page.getByTestId('fork-provider-dialog');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByTestId('fork-model-picker').locator('button').first().click();
      await page.getByRole('button', { name: 'Model Tier Only' }).click();
      await page.getByTestId('reply-service-tier-future-speed').click();
      await page.keyboard.press('Escape');
      assert.equal(
        (await dialog.getByTestId('reply-model-service-tier').textContent())?.trim(),
        'Future Speed',
      );
      await assertCleanLayout(page, `E1-06-quadrant-${q.name}`, errors);
      if (q.name === 'desktop-light') {
        const before = fx.forked.length;
        const [req, res] = await Promise.all([
          page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
          page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
          dialog.getByTestId('fork-confirm-btn').click(),
        ]);
        assert.equal(res.status(), 200);
        assert.equal(fx.forked.length, before + 1);
        const sent = (req.postDataJSON() as { settings?: ReplySettings }).settings;
        assert.deepEqual(sent, {
          provider: 'proxy-tier',
          model: 'model-tier-only',
          serviceTier: 'future-speed',
        });
        assert.deepEqual(fx.forked.at(-1)!.settings, sent);
      }
      await context.close();
    }

    // 2. Identical { model, effort, serviceTier } across Direct Fork, Continue, Armed Composer Fork
    const expectedTriple = {
      provider: 'proxy-tier',
      model: 'model-tier',
      effort: 'high',
      serviceTier: 'ultrafast',
    };
    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    const pickTriple = async (pickerTestId: string) => {
      await page.getByTestId(pickerTestId).locator('button').first().click();
      await page.getByRole('button', { name: 'Model Tier', exact: true }).click();
      await page.getByRole('button', { name: '高', exact: true }).click();
      await page.getByTestId('reply-service-tier-ultrafast').click();
      await page.keyboard.press('Escape');
    };

    await gotoSession(page, fx.address, fx.forkLocalId, 'Seed prompt fork-local');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-tier').click();
    await pickTriple('fork-model-picker');
    const [dReq, dRes] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
      page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
      page.getByTestId('fork-confirm-btn').click(),
    ]);
    assert.equal(dRes.status(), 200);
    assert.deepEqual(
      (dReq.postDataJSON() as { settings?: ReplySettings }).settings,
      expectedTriple,
    );
    assert.deepEqual(fx.forked.at(-1)!.settings, expectedTriple);
    await page.getByTestId('fork-provider-dialog').waitFor({ state: 'hidden' });

    await gotoSession(page, fx.address, fx.failedLocalId, 'Seed prompt failed-local');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    await page.getByTestId('continue-channel-codex-proxy-tier').click();
    await pickTriple('continue-model-picker');
    const [cReq, cRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      page.getByTestId('continue-confirm-btn').click(),
    ]);
    assert.equal(cRes.status(), 200);
    assert.deepEqual(
      extractCreateBody<{ settings?: ReplySettings }>(cReq).settings,
      expectedTriple,
    );
    assert.deepEqual(fx.created.at(-1)!.settings, expectedTriple);
    await page.getByTestId('continue-session-dialog').waitFor({ state: 'hidden' });

    await gotoSession(page, fx.address, fx.forkPromptReqId, 'Seed prompt fork-prompt-req');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-tier').click();
    await pickTriple('fork-model-picker');
    await page.getByTestId('fork-arm-btn').click();
    await page.getByTestId('fork-armed-banner').waitFor({ state: 'visible' });
    await page.getByTestId('reply-input').click();
    await page.keyboard.type('Composer fork ultrafast positive');
    const [aReq, aRes] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
      page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
      page.getByTestId('send').click(),
    ]);
    assert.equal(aRes.status(), 200);
    assert.deepEqual(
      (aReq.postDataJSON() as { settings?: ReplySettings }).settings,
      expectedTriple,
    );
    assert.deepEqual(fx.forked.at(-1)!.settings, expectedTriple);
    await page.getByTestId('fork-armed-banner').waitFor({ state: 'hidden' });

    // 3. TOP #1 FAIL-CLOSED: Armed Composer Fork when ultrafast revoked -> MUST NOT silently downgrade to 'fast' (0 writes!)
    await gotoSession(page, fx.address, fx.forkPromptReqId, 'Seed prompt fork-prompt-req');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-tier-only').click();
    await page.getByTestId('fork-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Model Tier Only', exact: true }).click();
    await page.getByTestId('reply-service-tier-ultrafast').click();
    await page.keyboard.press('Escape');
    await page.getByTestId('fork-arm-btn').click();
    await page.getByTestId('fork-armed-banner').waitFor({ state: 'visible' });

    fx.setTierMode('revoke-ultrafast');
    fx.invalidateTierCache();
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage))
        if (k.startsWith('pier:model-catalog:')) localStorage.removeItem(k);
    });
    await page.getByTestId('reply-input').click();
    await page.keyboard.type('Must block when ultrafast revoked');
    const forksBeforeTier = fx.forked.length;
    await page.getByTestId('send').click();
    await page.waitForTimeout(400);
    assert.equal(
      fx.forked.length,
      forksBeforeTier,
      `Armed Composer Fork MUST block revoked ultrafast with 0 writes (got tier=${fx.forked.at(-1)?.settings?.serviceTier})`,
    );
    await page.locator('[role="alert"]').first().waitFor({ state: 'visible', timeout: 8_000 });

    // 4. FAIL-CLOSED: Direct Fork when explicit effort ('high') revoked -> MUST block with 0 writes!
    fx.setTierMode('full');
    fx.invalidateTierCache();
    await gotoSession(page, fx.address, fx.forkLocalId, 'Seed prompt fork-local');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-tier').click();
    await page.getByTestId('fork-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await page.getByRole('button', { name: '高', exact: true }).click();
    await page.getByTestId('reply-service-tier-ultrafast').click();
    fx.setTierMode('revoke-high-effort');
    fx.invalidateTierCache();
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const forksBeforeEffort = fx.forked.length;
    await page.getByTestId('fork-confirm-btn').click();
    await page
      .getByTestId('fork-provider-dialog')
      .locator('[role="alert"]')
      .first()
      .waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(200);
    assert.equal(
      fx.forked.length,
      forksBeforeEffort,
      'Direct Fork MUST block revoked explicit effort with 0 writes',
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fx.address}/`);
    await openMobileCompose(page);
    await assertCleanLayout(page, 'E1-06-mobile', errors);
    await context.close();
  },
);

test(
  'E1-07 (P1-12): Create preserves explicit model/effort/serviceTier across catalog hot-refresh revocation and fails closed with draft preserved and 0 writes',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    // 1. Proxy Create: select explicit model + effort ('high') + serviceTier ('ultrafast') -> hot-refresh revoking ultrafast
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    const panel = page.getByTestId('execution-panel');
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-proxy-tier').click();
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await panel.getByRole('button', { name: '高', exact: true }).click();
    await panel.getByTestId('exec-service-tier-ultrafast').click();

    fx.setTierMode('revoke-ultrafast');
    fx.invalidateTierCache();
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );

    // Must NOT silently downgrade or erase explicit ultrafast on hot refresh
    assert.equal(
      await panel.getByTestId('exec-service-tier-default').getAttribute('aria-pressed'),
      'false',
      'hot refresh MUST NOT silently reset explicit ultrafast back to Default',
    );
    assert.equal(
      await panel.getByTestId('exec-service-tier-fast').getAttribute('aria-pressed'),
      'false',
      'hot refresh MUST NOT silently downgrade explicit ultrafast to fast',
    );

    await page.keyboard.press('Escape');
    const promptText = 'Create draft must survive revoked ultrafast';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(promptText);

    const createdBeforeUltrafast = fx.created.length;
    await page.getByTestId('home-send').click();
    const alertBanner = page.getByTestId('failed-send-banner');
    await alertBanner.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeUltrafast,
      'Create MUST fail closed with 0 backend writes when explicit serviceTier is revoked',
    );
    const alertMsg = (await alertBanner.textContent()) ?? '';
    assert.match(alertMsg, /ultrafast|速度档位|Speed tier/i);
    assert.ok(
      ((await page.getByTestId('home-prompt').textContent()) ?? '').includes(promptText),
      'Create draft text must remain intact after validation block',
    );

    // Retrying without changing the revoked explicit parameter MUST remain blocked with 0 writes
    await page.getByTestId('failed-send-retry').click();
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeUltrafast,
      'Create retry MUST still fail closed with 0 writes while revoked tier is selected',
    );

    // Switching explicitly to supported 'fast' clears the block and creates cleanly
    await page.getByTestId('new-session-exec-trigger').click();
    await panel.getByTestId('exec-service-tier-fast').click();
    await page.keyboard.press('Escape');
    const [okReq, okRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      page.getByTestId('home-send').click(),
    ]);
    assert.equal(okRes.status(), 200);
    assert.deepEqual(extractCreateBody<{ settings?: ReplySettings }>(okReq).settings, {
      provider: 'proxy-tier',
      model: 'model-tier',
      effort: 'high',
      serviceTier: 'fast',
    });
    assert.equal(fx.created.length, createdBeforeUltrafast + 1);

    // 2. Proxy Create: revoke explicit effort ('high') via hot refresh -> block with 0 writes
    fx.setTierMode('full');
    fx.invalidateTierCache();
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-proxy-tier').click();
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await panel.getByRole('button', { name: '高', exact: true }).click();
    await panel.getByTestId('exec-service-tier-ultrafast').click();

    fx.setTierMode('revoke-high-effort');
    fx.invalidateTierCache();
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const effortPrompt = 'Create draft must survive revoked high effort';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(effortPrompt);

    const createdBeforeEffort = fx.created.length;
    await page.getByTestId('home-send').click();
    await page.getByTestId('failed-send-banner').waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeEffort,
      'Create MUST fail closed with 0 writes when explicit effort is revoked',
    );
    assert.ok(((await page.getByTestId('home-prompt').textContent()) ?? '').includes(effortPrompt));

    // 3. Native Create: explicit model + effort + ultrafast -> hot-refresh revoking ultrafast -> block with 0 writes
    fx.setNativeTiered(true);
    fx.setTierMode('full');
    fx.invalidateTierCache();
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-native').click();
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await panel.getByRole('button', { name: '高', exact: true }).click();
    await panel.getByTestId('exec-service-tier-ultrafast').click();

    fx.setTierMode('revoke-ultrafast');
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const nativePrompt = 'Native create draft survives revoked ultrafast';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(nativePrompt);

    const createdBeforeNative = fx.created.length;
    await page.getByTestId('home-send').click();
    await page.getByTestId('failed-send-banner').waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeNative,
      'Native Create MUST fail closed with 0 writes when explicit ultrafast is revoked',
    );
    assert.ok(((await page.getByTestId('home-prompt').textContent()) ?? '').includes(nativePrompt));

    await assertCleanLayout(page, 'E1-07', errors);
  },
);

test(
  'E1-08 (R2-P1-12): Explicit native model MUST fail closed with 0 writes when catalog fails, refreshes empty, or canListModels is false (while keeping proxy custom models)',
  { timeout: 120_000 },
  async (t) => {
    // 1. Direct single-source-of-truth contract assertions (Create / Fork / Continue)
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: { model: 'native-explicit' },
          provider: { id: nativeProviderId },
          allowModelFallback: false,
          explicit: { model: true, effort: false, serviceTier: false },
          canListModels: true,
          isEn: true,
          loadCatalog: async () => {
            throw new Error('upstream 502');
          },
        }),
      /native-explicit|model|unavailable|verify/i,
      'explicit native model MUST reject when catalog fails to load',
    );
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: { model: 'native-explicit' },
          provider: { id: nativeProviderId },
          allowModelFallback: false,
          explicit: { model: true, effort: false, serviceTier: false },
          canListModels: true,
          isEn: false,
          loadCatalog: async () => ({
            controls: { model: true, effort: true, serviceTier: true },
            models: [],
          }),
        }),
      /native-explicit|模型/,
      'explicit native model MUST reject when catalog refreshes empty',
    );
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: { model: 'native-explicit' },
          provider: { id: nativeProviderId },
          allowModelFallback: false,
          explicit: { model: true, effort: false, serviceTier: false },
          canListModels: false,
          isEn: false,
          loadCatalog: async () => {
            throw new Error('should not load when canListModels is false');
          },
        }),
      /native-explicit|模型/,
      'explicit native model MUST reject instead of silently dropping when canListModels is false',
    );
    // Non-explicit (inherited) native model degrades safely to {} when catalog fails or is empty
    assert.deepEqual(
      await resolveValidatedForkSettings({
        model: 'inherited-native',
        effort: 'high',
        serviceTier: 'fast',
        provider: { id: nativeProviderId },
        allowModelFallback: true,
        canListModels: true,
        loadCatalog: async () => {
          throw new Error('catalog offline');
        },
      }),
      {},
    );
    // Proxy custom manual model (allowCustomModel) MUST remain allowed on empty/failed catalog
    assert.deepEqual(
      await validateTargetModelSubmission({
        settings: { model: 'custom-proxy-manual' },
        provider: { id: 'proxy-empty' },
        allowModelFallback: false,
        explicit: { model: true, effort: false, serviceTier: false },
        canListModels: false,
        isEn: true,
        loadCatalog: async () => ({ controls: { model: true, effort: false }, models: [] }),
      }),
      { model: 'custom-proxy-manual' },
    );

    // 2. Full browser Create E2E covering empty refresh, catalog load failure, and canListModels: false
    const fx = await createCatalogFixture(t);
    fx.setNativeTiered(true);
    fx.setTierMode('full');
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    let nativeCatalogMode: 'normal' | 'empty' | 'fail' = 'normal';
    let forceCanListModelsFalse = false;

    await page.route('**/api/sources/codex/create-models*', async (route) => {
      if (nativeCatalogMode === 'empty') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            controls: { model: true, effort: true, serviceTier: true },
            models: [],
          }),
        });
        return;
      }
      if (nativeCatalogMode === 'fail') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream_unavailable', message: 'Catalog failed' }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/runtimes*', async (route) => {
      if (!forceCanListModelsFalse) {
        await route.continue();
        return;
      }
      const resp = await route.fetch();
      const list = (await resp.json()) as Array<Record<string, unknown>>;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          list.map((rt) => (rt.id === 'codex' ? { ...rt, canListModels: false } : rt)),
        ),
      });
    });

    // Select explicit native model 'model-tier'
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    const panel = page.getByTestId('execution-panel');
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-native').click();
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();

    // Case A: Catalog refreshes to empty -> block before dispatch, show alert, preserve draft, 0 writes
    nativeCatalogMode = 'empty';
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const draftText = 'Explicit native model draft must survive all verification blocks';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(draftText);

    const createdBeforeEmpty = fx.created.length;
    await page.getByTestId('home-send').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="failed-send-banner"]')?.textContent ?? '').includes(
        '已不在当前运行时可用列表中',
      ),
    );
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeEmpty,
      'Create MUST block with 0 writes when native catalog refreshes empty',
    );
    assert.ok(
      ((await page.getByTestId('home-prompt').textContent()) ?? '').includes(draftText),
      'draft text MUST be preserved after empty-catalog block',
    );

    // Case B: Catalog fails to load (502) after reload with preserved explicit draft -> block with 0 writes
    nativeCatalogMode = 'fail';
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('pier:model-catalog:')) localStorage.removeItem(k);
      }
    });
    await page.reload();
    await page.getByTestId('home-prompt').waitFor({ state: 'visible' });
    assert.ok(((await page.getByTestId('home-prompt').textContent()) ?? '').includes(draftText));
    const createdBeforeFail = fx.created.length;
    await page.getByTestId('failed-send-retry').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="failed-send-banner"]')?.textContent ?? '').includes(
        '模型列表加载失败',
      ),
    );
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeFail,
      'Create MUST block with 0 writes when native catalog fails to load',
    );
    assert.ok(
      ((await page.getByTestId('home-prompt').textContent()) ?? '').includes(draftText),
      'draft text MUST be preserved after catalog-failure block',
    );

    // Case C: Runtime reports canListModels: false -> block instead of silently dropping explicit model
    forceCanListModelsFalse = true;
    await page.reload();
    await page.getByTestId('home-prompt').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    const createdBeforeNoList = fx.created.length;
    await page.getByTestId('failed-send-retry').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="failed-send-banner"]')?.textContent ?? '').includes(
        '目标运行时不支持指定模型',
      ),
    );
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeNoList,
      'Create MUST block with 0 writes when canListModels is false for explicit native model',
    );
    assert.ok(
      ((await page.getByTestId('home-prompt').textContent()) ?? '').includes(draftText),
      'draft text MUST be preserved when canListModels is false',
    );

    await assertCleanLayout(page, 'E1-08', errors);
  },
);

test(
  'E1-09 (R3-#10a): ContinueInNewSessionDialog explicit native model MUST block with alert and 0 writes when same runtime refreshes canListModels=false',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    fx.setNativeTiered(true);
    fx.setTierMode('full');
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    await page.addInitScript(() => {
      const origNow = Date.now.bind(Date);
      let offset = 0;
      Date.now = () => origNow() + offset;
      (window as unknown as { __advanceClockMs?: (ms: number) => void }).__advanceClockMs = (
        ms: number,
      ) => {
        offset += ms;
      };
    });

    let forceCanListModelsFalse = false;
    await page.route('**/api/create/catalog*', async (route) => {
      if (!forceCanListModelsFalse) {
        await route.continue();
        return;
      }
      const resp = await route.fetch();
      const body = (await resp.json()) as {
        runtimes: Array<Record<string, unknown>>;
        channels: Array<Record<string, unknown>>;
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          runtimes: body.runtimes.map((rt) =>
            rt.id === 'codex' ? { ...rt, canListModels: false } : rt,
          ),
        }),
      });
    });

    await gotoSession(page, fx.address, fx.failedLocalId, 'Seed prompt failed-local');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const dialog = page.getByTestId('continue-session-dialog');
    await dialog.waitFor({ state: 'visible' });

    // Select native Codex channel and explicitly pick native model 'Model Tier'
    await dialog.getByTestId('continue-channel-codex-native').click();
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'Model Tier',
      ),
    );

    const customDraft = 'Preserve instruction when canListModels turns false';
    const includeCheckbox = dialog.getByTestId('continue-include-instruction');
    if (!(await includeCheckbox.isChecked())) await includeCheckbox.check();
    await dialog.getByTestId('continue-instruction-input').fill(customDraft);

    // Same runtime refreshes canListModels -> false while dialog stays open with explicit native model
    forceCanListModelsFalse = true;
    const [refetchRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/create/catalog') && r.request().method() === 'GET',
      ),
      page.evaluate(() => {
        (window as unknown as { __advanceClockMs?: (ms: number) => void }).__advanceClockMs?.(
          15_000,
        );
        window.dispatchEvent(new Event('visibilitychange'));
      }),
    ]);
    assert.equal(refetchRes.status(), 200);
    await page.waitForFunction(() =>
      Boolean(document.querySelector('[data-testid="continue-model-picker"] .is-static')),
    );

    // Submitting MUST fail closed with explicit alert, preserve dialog/instruction, and create 0 sessions
    const createdBefore = fx.created.length;
    await dialog.getByTestId('continue-confirm-btn').click();
    const alert = dialog.getByTestId('continue-dialog-error');
    await alert.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBefore,
      'Continue MUST NOT bypass validation or silently downgrade to default model when canListModels becomes false',
    );
    assert.match((await alert.textContent()) ?? '', /目标运行时不支持指定模型|not supported/i);
    assert.equal(await dialog.getByTestId('continue-instruction-input').inputValue(), customDraft);
    await assertCleanLayout(page, 'E1-09', errors);
  },
);

test(
  'E1-10 (R3-#10b): After initial catalog enters 5-min cache, failed manual refresh MUST revoke verification eligibility across Create, Continue, and Fork (0 writes + draft preserved), recovering after a successful refresh',
  { timeout: 150_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    fx.setNativeTiered(true);
    fx.setTierMode('full');
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    let catalogMode: 'normal' | 'fail' = 'normal';
    await page.route('**/api/sources/*/create-models*', async (route) => {
      if (catalogMode === 'fail') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream_unavailable', message: 'Manual refresh 502' }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/providers/proxy-tier/models*', async (route) => {
      if (catalogMode === 'fail') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream_unavailable', message: 'Proxy refresh 502' }),
        });
        return;
      }
      await route.continue();
    });

    // 1. Create entrypoint
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    const panel = page.getByTestId('execution-panel');
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-native').click();
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();

    catalogMode = 'fail';
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');

    const createDraft = 'Create draft MUST NOT reuse 5-min cache after failed manual refresh';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(createDraft);

    const createdBeforeCreate = fx.created.length;
    await page.getByTestId('home-send').click();
    const createBanner = page.getByTestId('failed-send-banner');
    await createBanner.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeCreate,
      'Create MUST block with 0 writes instead of reusing 5-min cache after failed manual refresh',
    );
    assert.match((await createBanner.textContent()) ?? '', /模型列表加载失败|failed to load/i);
    assert.ok(((await page.getByTestId('home-prompt').textContent()) ?? '').includes(createDraft));

    // Recover via successful manual refresh -> Create succeeds cleanly
    catalogMode = 'normal';
    await page.getByTestId('new-session-exec-trigger').click();
    await panel.waitFor({ state: 'visible' });
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const [createOkReq, createOkRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      page.getByTestId('home-send').click(),
    ]);
    assert.equal(createOkRes.status(), 200);
    assert.equal(
      extractCreateBody<{ settings?: ReplySettings }>(createOkReq).settings?.model,
      'model-tier',
    );
    assert.equal(fx.created.length, createdBeforeCreate + 1);

    // 2. Continue entrypoint
    await gotoSession(page, fx.address, fx.failedLocalId, 'Seed prompt failed-local');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const contDialog = page.getByTestId('continue-session-dialog');
    await contDialog.waitFor({ state: 'visible' });
    await contDialog.getByTestId('continue-channel-codex-native').click();
    await contDialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Model Tier', exact: true }).click();

    catalogMode = 'fail';
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');

    const continueDraft = 'Continue draft MUST NOT reuse 5-min cache after failed manual refresh';
    const contCheck = contDialog.getByTestId('continue-include-instruction');
    if (!(await contCheck.isChecked())) await contCheck.check();
    await contDialog.getByTestId('continue-instruction-input').fill(continueDraft);

    const createdBeforeContinue = fx.created.length;
    await contDialog.getByTestId('continue-confirm-btn').click();
    const contAlert = contDialog.getByTestId('continue-dialog-error');
    await contAlert.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBeforeContinue,
      'Continue MUST block with 0 writes instead of reusing 5-min cache after failed manual refresh',
    );
    assert.match((await contAlert.textContent()) ?? '', /模型列表加载失败|failed to load/i);
    assert.equal(
      await contDialog.getByTestId('continue-instruction-input').inputValue(),
      continueDraft,
    );

    catalogMode = 'normal';
    await contDialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const [contOkReq, contOkRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      contDialog.getByTestId('continue-confirm-btn').click(),
    ]);
    assert.equal(contOkRes.status(), 200);
    assert.equal(
      extractCreateBody<{ settings?: ReplySettings }>(contOkReq).settings?.model,
      'model-tier',
    );
    assert.equal(fx.created.length, createdBeforeContinue + 1);
    await contDialog.waitFor({ state: 'hidden' });

    // 3. Fork entrypoint (proxy-tier with explicit model + effort + serviceTier)
    await gotoSession(page, fx.address, fx.forkLocalId, 'Seed prompt fork-local');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-tier').click();
    const forkDialog = page.getByTestId('fork-provider-dialog');
    await forkDialog.waitFor({ state: 'visible' });
    await forkDialog.getByTestId('fork-model-picker').locator('button').first().click();
    await page.getByRole('button', { name: 'Model Tier', exact: true }).click();
    await page.getByRole('button', { name: '高', exact: true }).click();
    await page.getByTestId('reply-service-tier-ultrafast').click();

    catalogMode = 'fail';
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');

    const forkDraft = 'Fork draft MUST NOT reuse 5-min cache after failed manual refresh';
    await forkDialog.getByTestId('fork-prompt-input').fill(forkDraft);

    const forksBefore = fx.forked.length;
    await forkDialog.getByTestId('fork-confirm-btn').click();
    const forkAlert = forkDialog.locator('[role="alert"]').first();
    await forkAlert.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.forked.length,
      forksBefore,
      'Fork MUST block with 0 writes instead of reusing 5-min cache after failed manual refresh',
    );
    assert.match((await forkAlert.textContent()) ?? '', /模型列表加载失败|failed to load/i);
    assert.equal(await forkDialog.getByTestId('fork-prompt-input').inputValue(), forkDraft);

    catalogMode = 'normal';
    await forkDialog.getByTestId('fork-model-picker').locator('button').first().click();
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');
    const [forkOkReq, forkOkRes] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
      page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
      forkDialog.getByTestId('fork-confirm-btn').click(),
    ]);
    assert.equal(forkOkRes.status(), 200);
    assert.deepEqual((forkOkReq.postDataJSON() as { settings?: ReplySettings }).settings, {
      provider: 'proxy-tier',
      model: 'model-tier',
      effort: 'high',
      serviceTier: 'ultrafast',
    });
    assert.equal(fx.forked.length, forksBefore + 1);

    await assertCleanLayout(page, 'E1-10', errors);
  },
);

test(
  'E1-11 (R4-#10 Browser E2E): Late ordinary query returning daemon cached snapshot after failed manual refresh MUST NOT clear failure or allow submit until a subsequent authoritative refresh succeeds',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    fx.setNativeTiered(true);
    fx.setTierMode('full');
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    let phase: 'warm' | 'race' | 'still-down' | 'recovered' = 'warm';
    let releaseManualFail!: () => void;
    const manualFailGate = new Promise<void>((resolve) => {
      releaseManualFail = resolve;
    });
    let manualSeen!: () => void;
    const manualSeenPromise = new Promise<void>((resolve) => {
      manualSeen = resolve;
    });
    let releaseLateOrdinary!: () => void;
    const lateOrdinaryGate = new Promise<void>((resolve) => {
      releaseLateOrdinary = resolve;
    });
    let ordinarySeen!: () => void;
    const ordinarySeenPromise = new Promise<void>((resolve) => {
      ordinarySeen = resolve;
    });
    let ordinaryCountInRace = 0;

    await page.route('**/api/sources/*/create-models*', async (route) => {
      const url = new URL(route.request().url());
      const isRefresh =
        url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      if (phase === 'warm') {
        await route.continue();
        return;
      }
      if (phase === 'race') {
        if (isRefresh) {
          manualSeen();
          await manualFailGate;
          await route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'upstream_unavailable', message: 'Manual refresh 502' }),
          });
          return;
        }
        // Let the ordinary query fetch the real daemon ModelCatalogCache cached snapshot (200)
        // and deliver it AFTER manual refresh has already returned 502.
        const resp = await route.fetch();
        const body = await resp.text();
        ordinaryCountInRace += 1;
        ordinarySeen();
        await lateOrdinaryGate;
        await route.fulfill({
          status: resp.status(),
          contentType: 'application/json',
          body,
        });
        return;
      }
      if (phase === 'still-down') {
        if (isRefresh) {
          await route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'upstream_unavailable', message: 'Still 502' }),
          });
          return;
        }
        await route.continue();
        return;
      }
      await route.continue();
    });

    await page.addInitScript(() => {
      const origNow = Date.now.bind(Date);
      let offset = 0;
      Date.now = () => origNow() + offset;
      (window as unknown as { __advanceClockMs?: (ms: number) => void }).__advanceClockMs = (
        ms: number,
      ) => {
        offset += ms;
      };
    });

    // 1. Warm the catalog in both daemon ModelCatalogCache and browser QueryClient
    await page.goto(`${fx.address}/`);
    await page.getByTestId('new-session-exec-trigger').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-exec-trigger').click();
    const panel = page.getByTestId('execution-panel');
    await panel.waitFor({ state: 'visible' });
    await panel.getByTestId('provider-option-native').click();
    await panel.getByRole('button', { name: 'Model Tier', exact: true }).click();

    // Advance past 5-min staleTime so window focus fires a real ordinary refetch while manual refresh is in flight
    await page.evaluate(() => {
      (window as unknown as { __advanceClockMs?: (ms: number) => void }).__advanceClockMs?.(
        6 * 60_000,
      );
    });

    // 2. Start manual refresh (held), trigger window focus ordinary query (hits real daemon cache),
    //    fail manual refresh with 502, then release the late ordinary 200 snapshot!
    phase = 'race';
    await panel.locator('button.model-catalog-refresh').click();
    await manualSeenPromise;
    await page.evaluate(() => {
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await ordinarySeenPromise;
    assert.ok(
      ordinaryCountInRace >= 1,
      'Expected an in-flight ordinary query during manual refresh',
    );

    releaseManualFail();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    releaseLateOrdinary();
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');

    // 3. Submit while upstream is still 502 -> MUST remain blocked with 0 writes (late ordinary query did NOT clear failure!)
    phase = 'still-down';
    const draft = 'R4-10 draft must stay blocked after late ordinary query';
    await page.getByTestId('home-prompt').click();
    await page.keyboard.type(draft);
    const createdBefore = fx.created.length;
    await page.getByTestId('home-send').click();
    const banner = page.getByTestId('failed-send-banner');
    await banner.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.equal(
      fx.created.length,
      createdBefore,
      'Late ordinary query must NOT restore submit eligibility',
    );
    assert.match((await banner.textContent()) ?? '', /模型列表加载失败|failed to load/i);
    assert.ok(((await page.getByTestId('home-prompt').textContent()) ?? '').includes(draft));

    // 4. Upstream recovers -> authoritative manual refresh succeeds -> Submit succeeds cleanly
    phase = 'recovered';
    await page.getByTestId('new-session-exec-trigger').click();
    await panel.waitFor({ state: 'visible' });
    await panel.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');

    const [okReq, okRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      page.getByTestId('home-send').click(),
    ]);
    assert.equal(okRes.status(), 200);
    assert.equal(
      extractCreateBody<{ settings?: ReplySettings }>(okReq).settings?.model,
      'model-tier',
    );
    assert.equal(fx.created.length, createdBefore + 1);
    await assertCleanLayout(page, 'E1-11', errors);
  },
);

test(
  'E1-12 (R4-#11 Browser E2E): ContinueInNewSessionDialog blocks stale proxy auto-default model after authoritative empty catalog refresh while still allowing explicit manual custom model',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createCatalogFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const { context, page, errors } = await openPage(browser, QUADRANTS[0]!, fx.token);
    t.after(() => context.close());

    let proxyCatalogMode: 'initial' | 'fail-502' | 'empty' = 'initial';
    let refreshRequests = 0;
    await page.route('**/api/providers/proxy-no-default/models*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true') {
        refreshRequests += 1;
      }
      if (proxyCatalogMode === 'fail-502') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream_unavailable', message: 'Proxy 502' }),
        });
        return;
      }
      if (proxyCatalogMode === 'empty') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ controls: { model: true, effort: false }, models: [] }),
        });
        return;
      }
      await route.continue();
    });

    await gotoSession(page, fx.address, fx.failedLocalId, 'Seed prompt failed-local');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const dialog = page.getByTestId('continue-session-dialog');
    await dialog.waitFor({ state: 'visible' });

    // 1. Select proxy-no-default (no defaultModel, user enters NO manual model -> auto-selects nodef-m1)
    await dialog.getByTestId('continue-channel-codex-proxy-no-default').click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="continue-model-picker"]')?.textContent ?? '').includes(
        'NoDef M1',
      ),
    );

    const draftInstruction = 'R4-11 continue draft must not send stale nodef-m1';
    const check = dialog.getByTestId('continue-include-instruction');
    if (!(await check.isChecked())) await check.check();
    await dialog.getByTestId('continue-instruction-input').fill(draftInstruction);

    // 2. Manual refresh fails with 502 -> revokes verification while old nodef-m1 remains displayed
    proxyCatalogMode = 'fail-502';
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    await page.locator('button.model-catalog-refresh').click();
    await page.waitForFunction(
      () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
    );
    await page.keyboard.press('Escape');

    // 3. Upstream now succeeds with an authoritative EMPTY catalog [] -> Submit MUST block with 0 writes!
    proxyCatalogMode = 'empty';
    const refreshBeforeSubmit = refreshRequests;
    const createdBefore = fx.created.length;
    await dialog.getByTestId('continue-confirm-btn').click();
    const alert = dialog.getByTestId('continue-dialog-error');
    await alert.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(250);
    assert.ok(refreshRequests > refreshBeforeSubmit, 'Submit must trigger authoritative refresh=1');
    assert.equal(
      fx.created.length,
      createdBefore,
      'Continue MUST NOT submit stale auto-default nodef-m1 after authoritative empty catalog',
    );
    assert.match((await alert.textContent()) ?? '', /未返回可用模型|No models/i);
    assert.equal(
      await dialog.getByTestId('continue-instruction-input').inputValue(),
      draftInstruction,
    );

    // 4. User explicitly types a custom manual model on the same empty proxy channel -> Submit SUCCEEDS!
    await dialog.getByTestId('continue-model-picker').locator('button').first().click();
    const manualInput = page
      .locator(
        '[data-testid="reply-model-manual-input"], input[placeholder*="模型"], input[placeholder*="model"]',
      )
      .first();
    await manualInput.waitFor({ state: 'visible', timeout: 5_000 });
    await manualInput.fill('custom-manual-proxy-m');
    await manualInput.press('Enter');

    const [okReq, okRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      dialog.getByTestId('continue-confirm-btn').click(),
    ]);
    assert.equal(okRes.status(), 200);
    assert.equal(
      extractCreateBody<{ settings?: ReplySettings }>(okReq).settings?.model,
      'custom-manual-proxy-m',
    );
    assert.equal(fx.created.length, createdBefore + 1);
    await assertCleanLayout(page, 'E1-12', errors);
  },
);
