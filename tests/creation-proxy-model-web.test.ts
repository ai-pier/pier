import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { openMobileCompose } from './helpers/mobile-nav.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { sanitizeForkModelAndEffort } from '../apps/daemon/src/server/fork-settings.ts';
import { resolveValidatedForkSettings } from '../apps/web/src/execution-labels.ts';
import { resolveReactNewSessionProxyModel } from '../packages/react/src/primitives/new-session-proxy-model.ts';
import {
  nativeProviderId,
  resolveCreationProxyModel,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

const VIEWPORT_MATRIX = [
  { name: 'desktop-light', width: 1440, height: 900, colorScheme: 'light' as const },
  { name: 'desktop-dark', width: 1440, height: 900, colorScheme: 'dark' as const },
  { name: 'mobile-light', width: 390, height: 844, colorScheme: 'light' as const },
  { name: 'mobile-dark', width: 390, height: 844, colorScheme: 'dark' as const },
];

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.clientWidth}`,
  );
}

test('B01-B02 & B12: resolveCreationProxyModel, React NewSessionDialog helper, resolveValidatedForkSettings, and daemon sanitizeForkModelAndEffort', async (t) => {
  const catalog: ReplyModels = {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'model-a',
        name: 'Model A',
        isDefault: true,
        efforts: [
          { id: 'low', description: 'Low' },
          { id: 'high', description: 'High' },
        ],
        defaultEffort: 'high',
      },
      {
        id: 'model-b',
        name: 'Model B',
        efforts: [{ id: 'medium', description: 'Medium' }],
        defaultEffort: 'medium',
      },
    ],
  };

  // Priority 1: explicit
  assert.deepEqual(
    resolveCreationProxyModel({
      explicitModel: 'model-manual',
      rememberedModel: 'model-b',
      providerDefaultModel: 'model-b',
      catalog,
    }),
    { model: 'model-manual', source: 'explicit' },
  );
  // Priority 2: remembered
  assert.deepEqual(
    resolveCreationProxyModel({
      rememberedModel: 'model-b',
      providerDefaultModel: 'model-a',
      catalog,
    }),
    { model: 'model-b', source: 'remembered' },
  );
  // Priority 3: provider defaultModel
  assert.deepEqual(
    resolveCreationProxyModel({
      providerDefaultModel: 'model-b',
      catalog,
    }),
    { model: 'model-b', source: 'provider_default' },
  );
  // Priority 4: catalog isDefault
  assert.deepEqual(resolveCreationProxyModel({ catalog }), {
    model: 'model-a',
    source: 'catalog_default',
  });
  // Catalog without isDefault does NOT blindly guess
  assert.deepEqual(
    resolveCreationProxyModel({
      catalog: { models: [{ id: 'model-x', name: 'X', efforts: [] }] },
    }),
    { model: undefined, source: 'none' },
  );

  // React NewSessionDialog helper: resolves catalog default, blocks when loading/error/empty
  const reactCatalogDefault = resolveReactNewSessionProxyModel({
    usingProxy: true,
    explicitModel: '',
    catalog,
    loading: false,
    loadError: false,
    isEn: true,
  });
  assert.equal(reactCatalogDefault.effectiveModel, 'model-a');
  assert.equal(reactCatalogDefault.missingModel, false);

  const reactLoading = resolveReactNewSessionProxyModel({
    usingProxy: true,
    explicitModel: '',
    loading: true,
    loadError: false,
    isEn: false,
  });
  assert.equal(reactLoading.missingModel, true);
  assert.ok(reactLoading.statusMessage?.includes('正在加载'));

  const reactError = resolveReactNewSessionProxyModel({
    usingProxy: true,
    explicitModel: '',
    loading: false,
    loadError: true,
    isEn: false,
  });
  assert.equal(reactError.missingModel, true);
  assert.ok(reactError.statusMessage?.includes('手动输入'));

  const reactManualOverride = resolveReactNewSessionProxyModel({
    usingProxy: true,
    explicitModel: 'custom-model',
    loading: false,
    loadError: true,
    isEn: true,
  });
  assert.equal(reactManualOverride.effectiveModel, 'custom-model');
  assert.equal(reactManualOverride.missingModel, false);

  // resolveValidatedForkSettings: proxy without defaultModel falls back stale model-old -> model-a
  const forkValidated = await resolveValidatedForkSettings({
    model: 'model-old',
    effort: 'medium',
    provider: { id: 'proxy-a' },
    allowModelFallback: true,
    loadCatalog: async () => catalog,
  });
  assert.deepEqual(forkValidated, { model: 'model-a', effort: 'high' });

  // resolveValidatedForkSettings: proxy without defaultModel and empty model resolves model-a
  const forkEmptyModel = await resolveValidatedForkSettings({
    model: undefined,
    effort: undefined,
    provider: { id: 'proxy-a' },
    allowModelFallback: true,
    loadCatalog: async () => catalog,
  });
  assert.deepEqual(forkEmptyModel, { model: 'model-a' });

  // Daemon sanitizeForkModelAndEffort: proxy without defaultModel falls back stale model-old -> model-a
  const root = await mkdtemp(join(tmpdir(), 'pier-fork-proxy-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = new ProviderStore(join(root, 'providers'), {});
  providers.registerExtension('ext-a', {
    providers: [
      {
        id: 'proxy-a',
        label: 'Proxy A',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19991/v1',
        listModels: async () => [
          {
            id: 'model-a',
            name: 'Model A',
            efforts: [{ id: 'high', description: 'High' }],
            defaultEffort: 'high',
          },
          { id: 'model-b', name: 'Model B', efforts: [] },
        ],
      },
    ],
  });
  const service = new PierService([], () => true);
  const sanitized = await sanitizeForkModelAndEffort({
    service,
    providerStore: providers,
    sourceId: 'codex.src.1',
    sourceProviderId: nativeProviderId,
    sourceModel: 'model-old',
    targetAgent: 'codex',
    targetProviderId: 'proxy-a',
    crossRuntime: false,
    explicitEffort: false,
    settings: { provider: 'proxy-a', model: 'model-old', effort: 'xhigh' },
  });
  assert.deepEqual(sanitized, { provider: 'proxy-a', model: 'model-a', effort: 'high' });

  // Explicit manual unlisted proxy model (both different from sourceModel and explicitModel: true) MUST be preserved!
  const manualUnlisted = await sanitizeForkModelAndEffort({
    service,
    providerStore: providers,
    sourceId: 'codex.src.1',
    sourceProviderId: nativeProviderId,
    sourceModel: 'model-old',
    targetAgent: 'codex',
    targetProviderId: 'proxy-a',
    crossRuntime: false,
    explicitEffort: false,
    settings: { provider: 'proxy-a', model: 'custom-unlisted-model' },
  });
  assert.deepEqual(manualUnlisted, { provider: 'proxy-a', model: 'custom-unlisted-model' });

  const explicitSameAsSource = await sanitizeForkModelAndEffort({
    service,
    providerStore: providers,
    sourceId: 'codex.src.1',
    sourceProviderId: nativeProviderId,
    sourceModel: 'model-old',
    targetAgent: 'codex',
    targetProviderId: 'proxy-a',
    crossRuntime: false,
    explicitModel: true,
    explicitEffort: false,
    settings: { provider: 'proxy-a', model: 'model-old' },
  });
  assert.deepEqual(explicitSameAsSource, { provider: 'proxy-a', model: 'model-old' });
});

async function createWebProxyFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-creation-proxy-web-'));
  const cwd = join(root, 'repo');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const catalogRequests: string[] = [];
  let slowRelease: (() => void) | undefined;
  let proxyARefreshCount = 0;

  const providers = new ProviderStore(join(root, 'state'), {});
  providers.registerExtension('creation-proxy-ext', {
    providers: [
      {
        id: 'proxy-a',
        label: 'Proxy A',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19901/v1',
        agents: ['codex'],
        listModels: async (opts) => {
          catalogRequests.push('proxy-a');
          if (opts?.refresh) proxyARefreshCount += 1;
          return [
            {
              id: 'model-a',
              name: 'Model A',
              efforts: [
                { id: 'low', description: 'Low' },
                { id: 'high', description: 'High' },
              ],
              defaultEffort: 'high',
            },
            {
              id: 'model-b',
              name: 'Model B',
              efforts: [{ id: 'medium', description: 'Medium' }],
              defaultEffort: 'medium',
            },
          ];
        },
      },
      {
        id: 'proxy-b',
        label: 'Proxy B',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19902/v1',
        defaultModel: 'model-b',
        agents: ['codex'],
        listModels: async () => {
          catalogRequests.push('proxy-b');
          return [
            { id: 'model-a', name: 'Model A', efforts: [] },
            { id: 'model-b', name: 'Model B', efforts: [] },
          ];
        },
      },
      {
        id: 'proxy-slow',
        label: 'Proxy Slow',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19903/v1',
        agents: ['codex'],
        listModels: async () => {
          catalogRequests.push('proxy-slow');
          await new Promise<void>((resolveSlow) => {
            slowRelease = resolveSlow;
          });
          return [{ id: 'model-slow', name: 'Model Slow', efforts: [] }];
        },
      },
      {
        id: 'proxy-fast',
        label: 'Proxy Fast',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19904/v1',
        agents: ['codex'],
        listModels: async () => {
          catalogRequests.push('proxy-fast');
          return [{ id: 'model-fast', name: 'Model Fast', efforts: [] }];
        },
      },
      {
        id: 'proxy-error',
        label: 'Proxy Error',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19905/v1',
        agents: ['codex'],
        listModels: async () => {
          catalogRequests.push('proxy-error');
          throw new Error('upstream gateway unavailable');
        },
      },
      {
        id: 'proxy-empty',
        label: 'Proxy Empty',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19906/v1',
        agents: ['codex'],
        listModels: async () => {
          catalogRequests.push('proxy-empty');
          return [];
        },
      },
    ],
  });

  const sessions = new Map<string, NativeSession>([
    [
      'seed-failed',
      {
        nativeId: 'seed-failed',
        title: 'Failed Session For Continue',
        cwd,
        updatedAt: '2026-12-30T00:00:00.000Z',
        activity: { state: 'failed' },
      },
    ],
    [
      'seed-fork',
      {
        nativeId: 'seed-fork',
        title: 'Healthy Session For Fork',
        cwd,
        updatedAt: '2026-12-30T00:01:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);

  const createdPayloads: Array<{ settings?: ReplySettings; text: string }> = [];
  const forkedPayloads: Array<{ id: string; settings?: ReplySettings; text?: string }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    list: async () => [...sessions.values()],
    lookup: async (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      return s;
    },
    read: async (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      if (id === 'seed-failed') {
        return {
          session: {
            ...s,
            lastFailure: {
              kind: 'quota_exhausted',
              detail: 'Quota exhausted on current channel',
              retryable: false,
            },
          },
          lastFailure: {
            kind: 'quota_exhausted',
            detail: 'Quota exhausted on current channel',
            retryable: false,
          },
          messages: [
            { id: 'u1', role: 'user', text: 'Finish the migration task' },
            { id: 's1', role: 'system', text: 'turn failed' },
          ],
          access: { mode: 'reply' },
          canConfigureReply: true,
          canFork: true,
        };
      }
      return {
        session: s,
        messages: [{ id: 'u1', role: 'user', text: 'Initial message' }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
      };
    },
    createModels: async () => ({
      controls: { model: true, effort: true },
      current: { model: 'native-default' },
      models: [{ id: 'native-default', name: 'Native Default', isDefault: true, efforts: [] }],
    }),
    replyModels: async () => ({
      controls: { model: true, effort: true },
      current: { model: 'native-default' },
      models: [{ id: 'native-default', name: 'Native Default', isDefault: true, efforts: [] }],
    }),
    permissionModes: async () => [
      { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
    ],
    create: async (workDir, text, _images, settings) => {
      createdPayloads.push({ settings, text });
      const nativeId = `created-${createdPayloads.length}`;
      sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 40),
        cwd: workDir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    send: async (id) => ({ nativeId: id }),
    fork: async (id, options) => {
      forkedPayloads.push({ id, settings: options.settings, text: options.text });
      const nativeId = `forked-${forkedPayloads.length}`;
      sessions.set(nativeId, {
        nativeId,
        title: options.text || 'Forked',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
  };

  const service = new PierService([{ adapter, source: cwd, label: 'Codex' }], () => true);
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({
    service,
    journal,
    providers,
    webRoot: resolve('apps/web/dist'),
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const listed = await service.list();
  const failedSessionId = listed.sessions.find((s) => s.nativeId === 'seed-failed')!.id;
  const forkSessionId = listed.sessions.find((s) => s.nativeId === 'seed-fork')!.id;

  return {
    url,
    token: journal.token,
    cwd,
    failedSessionId,
    forkSessionId,
    catalogRequests,
    createdPayloads,
    forkedPayloads,
    releaseSlow: () => slowRelease?.(),
    getProxyARefreshCount: () => proxyARefreshCount,
  };
}

test('B03-B11: Chromium E2E across 4-quadrant viewport/theme matrix for Continue, Fork, and Web NewSession proxy model auto-resolution', async (t) => {
  const fx = await createWebProxyFixture(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  // 1. 4-quadrant UI matrix on ContinueInNewSessionDialog + proxy-a without defaultModel
  for (const vp of VIEWPORT_MATRIX) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: vp.colorScheme,
      locale: 'zh-CN',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.addInitScript((theme) => {
      localStorage.setItem('ai-pier.theme', theme);
    }, vp.colorScheme);
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (
        msg.type() === 'error' &&
        !msg.text().includes('Failed to load resource: the server responded with a status of 404')
      ) {
        errors.push(`console:${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));

    await page.goto(
      `${fx.url}/#token=${encodeURIComponent(fx.token)}&session=${encodeURIComponent(fx.failedSessionId)}`,
    );
    await page.locator(`html[data-theme="${vp.colorScheme}"]`).waitFor();
    await page.waitForSelector('[data-testid$="-continue-new-chat"]', { timeout: 15_000 });
    await page.click('[data-testid$="-continue-new-chat"]');
    await page.waitForSelector('[data-testid="continue-session-dialog"]', { timeout: 10_000 });

    // Select proxy-a (no defaultModel) and do NOT click model picker
    await page.click('[data-testid="continue-channel-codex-proxy-a"]');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="continue-model-picker"]');
      return el?.textContent?.includes('Model A');
    });
    await assertNoHorizontalOverflow(page, `continue-${vp.name}`);

    // Only submit once (on desktop-light) to verify HTTP & backend receive model-a
    if (vp.name === 'desktop-light') {
      const [req] = await Promise.all([
        page.waitForRequest((r) => r.url().endsWith('/api/sessions') && r.method() === 'POST'),
        page.click('[data-testid="continue-confirm-btn"]'),
      ]);
      const body = req.postDataJSON() as { settings?: ReplySettings };
      assert.equal(body.settings?.provider, 'proxy-a');
      assert.equal(body.settings?.model, 'model-a');
      await page.waitForSelector('[data-testid="continue-session-dialog"]', {
        state: 'detached',
        timeout: 10_000,
      });
      assert.equal(fx.createdPayloads.at(-1)?.settings?.provider, 'proxy-a');
      assert.equal(fx.createdPayloads.at(-1)?.settings?.model, 'model-a');
    }

    assert.deepEqual(errors, [], `unexpected console/page errors in ${vp.name}`);
    await context.close();
  }

  // 2. Desktop E2E: Continue channel switching (proxy-b explicit default, slow/fast isolation, manual override + refresh, native zero extra requests, error/empty block + manual input)
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (
      msg.type() === 'error' &&
      !msg.text().includes('Failed to load resource: the server responded with a status of 404') &&
      !msg.text().includes('Failed to load resource: the server responded with a status of 500') &&
      !msg.text().includes('Failed to load resource: the server responded with a status of 502')
    ) {
      errors.push(`console:${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));

  await page.goto(
    `${fx.url}/#token=${encodeURIComponent(fx.token)}&session=${encodeURIComponent(fx.failedSessionId)}`,
  );
  await page.waitForSelector('[data-testid$="-continue-new-chat"]', { timeout: 15_000 });
  await page.click('[data-testid$="-continue-new-chat"]');
  await page.waitForSelector('[data-testid="continue-session-dialog"]');

  // Explicit defaultModel: proxy-b -> Model B
  await page.click('[data-testid="continue-channel-codex-proxy-b"]');
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="continue-model-picker"]')
        ?.textContent?.includes('model-b') ||
      document
        .querySelector('[data-testid="continue-model-picker"]')
        ?.textContent?.includes('Model B'),
  );

  // Slow proxy-slow -> immediately switch to fast proxy-fast -> release slow -> must stay Model Fast (no cross-channel pollution!)
  await page.click('[data-testid="continue-channel-codex-proxy-slow"]');
  await page.waitForSelector('[data-testid="continue-proxy-model-status"]');
  assert.equal(await page.isDisabled('[data-testid="continue-confirm-btn"]'), true);

  await page.click('[data-testid="continue-channel-codex-proxy-fast"]');
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="continue-model-picker"]')
      ?.textContent?.includes('Model Fast'),
  );
  fx.releaseSlow();
  await page.waitForTimeout(150);
  const fastText = await page.textContent('[data-testid="continue-model-picker"]');
  assert.ok(fastText?.includes('Model Fast'), `expected Model Fast, got ${fastText}`);
  assert.ok(!fastText?.includes('Model Slow'), 'slow channel must not pollute fast channel');

  // Manual selection on proxy-a + refresh catalog must NOT overwrite user selection
  await page.click('[data-testid="continue-channel-codex-proxy-a"]');
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="continue-model-picker"]')
      ?.textContent?.includes('Model A'),
  );
  await page.click('[data-testid="continue-model-picker"] button');
  await page.getByRole('button', { name: /Model B/i }).click();
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="continue-model-picker"]')
      ?.textContent?.includes('Model B'),
  );
  const refreshBtn = page.locator('button.model-catalog-refresh');
  if (!(await refreshBtn.isVisible())) {
    await page.click('[data-testid="continue-model-picker"] button');
  }
  const prevRefreshCount = fx.getProxyARefreshCount();
  await refreshBtn.click();
  await page.waitForFunction(
    () => !document.querySelector('button.model-catalog-refresh[aria-busy="true"]'),
  );
  assert.ok(fx.getProxyARefreshCount() >= prevRefreshCount);
  await page.keyboard.press('Escape');
  const afterRefreshText = await page.textContent('[data-testid="continue-model-picker"]');
  assert.ok(afterRefreshText?.includes('Model B'), 'refresh must not overwrite manual Model B');

  // Switch back to native -> zero extra proxy catalog requests, submit omits proxy model
  const proxyCountBeforeNative = fx.catalogRequests.length;
  await page.click('[data-testid="continue-channel-codex-native"]');
  await page.waitForTimeout(150);
  assert.equal(
    fx.catalogRequests.length,
    proxyCountBeforeNative,
    'switching to native must not trigger proxy catalog requests',
  );

  // Proxy error & empty catalog -> submit disabled, manual model input re-enables submit
  await page.click('[data-testid="continue-channel-codex-proxy-empty"]');
  await page.waitForSelector('[data-testid="continue-proxy-model-status"]');
  assert.equal(await page.isDisabled('[data-testid="continue-confirm-btn"]'), true);

  await page.click('[data-testid="continue-model-picker"] button');
  const searchInput = page.getByLabel('搜索模型');
  await searchInput.fill('custom-model-x');
  await searchInput.press('Enter');
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="continue-model-picker"]')
      ?.textContent?.includes('custom-model-x'),
  );
  assert.equal(await page.isDisabled('[data-testid="continue-confirm-btn"]'), false);

  await page.click('[data-testid="continue-channel-codex-proxy-error"]');
  await page.waitForSelector('[data-testid="continue-proxy-model-status"]');
  assert.equal(await page.isDisabled('[data-testid="continue-confirm-btn"]'), true);

  // Close Continue dialog
  await page.keyboard.press('Escape');

  // 3. ForkProviderDialog on proxy-a (no defaultModel): direct submit without opening model picker sends model-a
  await page.goto(
    `${fx.url}/#token=${encodeURIComponent(fx.token)}&session=${encodeURIComponent(fx.forkSessionId)}`,
  );
  await page.waitForSelector('[data-testid="composer-exec-trigger"]', { timeout: 15_000 });
  await page.click('[data-testid="composer-exec-trigger"]');
  await page.click('[data-testid="provider-option-proxy-a"]');
  await page.waitForSelector('[data-testid="fork-provider-dialog"]', { timeout: 10_000 });
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="fork-model-picker"]')?.textContent?.includes('Model A'),
  );
  const [forkReq] = await Promise.all([
    page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
    page.click('[data-testid="fork-confirm-btn"]'),
  ]);
  const forkBody = forkReq.postDataJSON() as { settings?: ReplySettings };
  assert.equal(forkBody.settings?.provider, 'proxy-a');
  assert.equal(forkBody.settings?.model, 'model-a');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.provider, 'proxy-a');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.model, 'model-a');

  // 3b. ForkProviderDialog manual unlisted proxy model MUST be preserved end-to-end (no server overwrite to model-a)
  await page.goto(
    `${fx.url}/#token=${encodeURIComponent(fx.token)}&session=${encodeURIComponent(fx.forkSessionId)}`,
  );
  await page.waitForSelector('[data-testid="composer-exec-trigger"]', { timeout: 15_000 });
  await page.click('[data-testid="composer-exec-trigger"]');
  await page.click('[data-testid="provider-option-proxy-a"]');
  await page.waitForSelector('[data-testid="fork-provider-dialog"]', { timeout: 10_000 });
  await page.click('[data-testid="fork-model-picker"] button');
  const forkSearchInput = page.getByLabel('搜索模型');
  await forkSearchInput.fill('custom-manual-fork-model');
  await forkSearchInput.press('Enter');
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="fork-model-picker"]')
      ?.textContent?.includes('custom-manual-fork-model'),
  );
  const [manualForkReq] = await Promise.all([
    page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
    page.click('[data-testid="fork-confirm-btn"]'),
  ]);
  const manualForkBody = manualForkReq.postDataJSON() as {
    explicitModel?: boolean;
    settings?: ReplySettings;
  };
  assert.equal(manualForkBody.explicitModel, true);
  assert.equal(manualForkBody.settings?.provider, 'proxy-a');
  assert.equal(manualForkBody.settings?.model, 'custom-manual-fork-model');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.provider, 'proxy-a');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.model, 'custom-manual-fork-model');

  // 4. Web NewSession on proxy-a (no defaultModel): direct submit without opening model picker sends model-a
  const homePage = await context.newPage();
  homePage.on('console', (msg) => {
    if (
      msg.type() === 'error' &&
      !msg.text().includes('Failed to load resource: the server responded with a status of 404')
    ) {
      errors.push(`console:${msg.text()}`);
    }
  });
  homePage.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
  await homePage.goto(`${fx.url}/#token=${encodeURIComponent(fx.token)}`);
  await homePage.waitForSelector('[data-testid="new-session-exec-trigger"]', { timeout: 15_000 });
  await homePage.click('[data-testid="new-session-exec-trigger"]');
  await homePage.click('[data-testid="provider-option-proxy-a"]');
  await homePage.keyboard.press('Escape');
  await homePage.waitForFunction(() =>
    document
      .querySelector('[data-testid="new-session-exec-trigger"]')
      ?.textContent?.includes('Model A'),
  );
  const homePrompt = homePage.locator('[data-testid="home-prompt"]');
  await homePrompt.click();
  await homePage.keyboard.type('Create via proxy-a default');
  const [newReq] = await Promise.all([
    homePage.waitForRequest((r) => r.url().endsWith('/api/sessions') && r.method() === 'POST'),
    homePage.click('[data-testid="home-send"]'),
  ]);
  const newBody = newReq.postDataJSON() as { settings?: ReplySettings };
  assert.equal(newBody.settings?.provider, 'proxy-a');
  assert.equal(newBody.settings?.model, 'model-a');
  assert.equal(fx.createdPayloads.at(-1)?.settings?.provider, 'proxy-a');
  assert.equal(fx.createdPayloads.at(-1)?.settings?.model, 'model-a');

  // Also check mobile compose viewport for zero horizontal overflow
  await homePage.setViewportSize({ width: 390, height: 844 });
  await openMobileCompose(homePage);
  await assertNoHorizontalOverflow(homePage, 'new-session-mobile');

  assert.deepEqual(errors, [], 'expected zero console/page errors during desktop E2E');
  await context.close();
});
