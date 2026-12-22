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
import type { Adapter, NativeSession, ReplySettings } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

async function createWebFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-proxy-effort-web-'));
  const cwd = join(root, 'repo');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const providers = new ProviderStore(join(root, 'state'), {});
  providers.registerExtension('proxy-effort-ext', {
    providers: [
      {
        id: 'proxy-smart',
        label: 'Smart Proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'proxy-reasoner',
        agents: ['codex'],
        listModels: async () => [
          {
            id: 'proxy-reasoner',
            name: 'Proxy Reasoner',
            efforts: [
              { id: 'low', description: 'Low' },
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
              { id: 'xhigh', description: 'X-High' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'proxy-plain',
            name: 'Proxy Plain',
            efforts: [],
          },
        ],
      },
      {
        id: 'proxy-legacy',
        label: 'Legacy Proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19998/v1',
        defaultModel: 'legacy-model',
        agents: ['codex'],
        listModels: async () => [{ id: 'legacy-model', name: 'Legacy Model' }],
      },
    ],
  });

  const sessions = new Map<string, NativeSession>([
    [
      'seed-native',
      {
        nativeId: 'seed-native',
        title: 'Seed Native Session',
        cwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 10, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
    [
      'seed-proxy',
      {
        nativeId: 'seed-proxy',
        title: 'Seed Proxy Session',
        cwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 11, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);
  const boundProviders = new Map<string, string>([['seed-proxy', 'proxy-smart']]);
  const currentModels = new Map<string, { model: string; effort?: string }>([
    ['seed-proxy', { model: 'proxy-reasoner', effort: 'high' }],
  ]);

  const createdPayloads: Array<{ settings?: ReplySettings; text: string }> = [];
  const sentPayloads: Array<{ id: string; settings?: ReplySettings; text: string }> = [];
  const forkedPayloads: Array<{ id: string; settings?: ReplySettings; text?: string }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    sessionProvider: (id) => boundProviders.get(id),
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      return s;
    },
    async read(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('missing');
      const cur = currentModels.get(id);
      return {
        session: s,
        messages: [{ id: 'm1', role: 'user', text: s.title }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        ...(cur && { replySelection: cur }),
      };
    },
    async createModels() {
      return {
        controls: { model: true, effort: true },
        models: [
          {
            id: 'native-model',
            name: 'Native Model',
            isDefault: true,
            defaultEffort: 'medium',
            efforts: [
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
            ],
          },
        ],
        current: { model: 'native-model', effort: 'medium' },
      };
    },
    async replyModels(id) {
      const p = boundProviders.get(id);
      if (p) {
        const cur = currentModels.get(id);
        return providers.replyModels(p, {
          currentModel: cur?.model,
          currentEffort: cur?.effort,
        });
      }
      return {
        controls: { model: true, effort: true },
        models: [
          {
            id: 'native-model',
            name: 'Native Model',
            isDefault: true,
            defaultEffort: 'medium',
            efforts: [{ id: 'medium', description: '' }],
          },
        ],
        current: { model: 'native-model', effort: 'medium' },
      };
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: '请求批准', description: '执行前询问', isDefault: true },
        { id: 'read-only', label: '只读', description: '仅读取分析' },
      ];
    },
    async create(workDir, text, _images, settings) {
      createdPayloads.push({ settings, text });
      const nativeId = `created-${createdPayloads.length}`;
      if (settings?.provider && settings.provider !== 'native') {
        boundProviders.set(nativeId, settings.provider);
      }
      if (settings?.model) {
        currentModels.set(nativeId, { model: settings.model, effort: settings.effort });
      }
      sessions.set(nativeId, {
        nativeId,
        title: text,
        cwd: workDir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(id, text, _images, settings) {
      sentPayloads.push({ id, settings, text });
      return { nativeId: id };
    },
    async fork(id, options) {
      forkedPayloads.push({ id, settings: options.settings, text: options.text });
      const forkedId = `forked-${forkedPayloads.length}`;
      if (options.settings?.provider && options.settings.provider !== 'native') {
        boundProviders.set(forkedId, options.settings.provider);
      }
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: options.text || 'Forked',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: forkedId };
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

  return { url, token: journal.token, cwd, createdPayloads, sentPayloads, forkedPayloads };
}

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

test('Proxy reasoning effort UI works across NewSession, Composer, Fork dialog, light/dark themes, and desktop/mobile viewports', async (t) => {
  const fx = await createWebFixture(t);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  // 1. Desktop 1440x900 (light & dark): NewSession + Composer + Fork
  const desktop = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 900 },
  });
  await desktop.addInitScript((tkn) => {
    sessionStorage.setItem('ai-pier.token', tkn);
    localStorage.setItem('ai-pier.theme', 'light');
  }, fx.token);
  t.after(() => desktop.close());
  const page = await desktop.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(fx.url + '/');
  await page.getByTestId('new-session-exec-trigger').waitFor();

  // Home NewSession: pick Smart Proxy -> effort pills visible -> pick xhigh -> switch to proxy-plain clears & hides -> switch back & submit
  await page.getByTestId('new-session-exec-trigger').click();
  const panel = page.getByTestId('execution-panel');
  await panel.waitFor();
  await panel.getByTestId('provider-option-proxy-smart').click();

  const effortGroup = panel.getByRole('group', { name: '思考深度' });
  await effortGroup.waitFor();
  await effortGroup.getByRole('button', { name: '很高' }).click();
  assert.match((await page.getByTestId('new-session-exec-trigger').textContent()) ?? '', /很高/);

  // Switch to non-reasoning model proxy-plain -> effort cleared & effort section hidden
  await panel.getByRole('button', { name: 'Proxy Plain' }).click();
  assert.equal(await effortGroup.count(), 0);
  assert.doesNotMatch(
    (await page.getByTestId('new-session-exec-trigger').textContent()) ?? '',
    /很高|高|中|低/,
  );

  // Switch back to proxy-reasoner -> effort section reappears (and prior effort was cleared)
  await panel.getByRole('button', { name: 'Proxy Reasoner' }).click();
  await effortGroup.waitFor();
  await effortGroup.getByRole('button', { name: '高', exact: true }).click();

  // Verify legacy proxy without efforts keeps effort selector hidden
  await panel.getByTestId('provider-option-proxy-legacy').click();
  assert.equal(await effortGroup.count(), 0);

  // Switch back to Smart Proxy and create with effort: 'high'
  await panel.getByTestId('provider-option-proxy-smart').click();
  await effortGroup.waitFor();
  await effortGroup.getByRole('button', { name: '高', exact: true }).click();
  await page.keyboard.press('Escape');

  await page.getByTestId('home-prompt').fill('Create proxy session with effort');
  await page.getByTestId('home-send').click();
  await page
    .waitForFunction(
      () => location.pathname.includes('/sessions/') || location.hash.includes('created-1'),
      {
        timeout: 8_000,
      },
    )
    .catch(() => {});
  assert.equal(fx.createdPayloads.length, 1);
  assert.deepEqual(fx.createdPayloads[0].settings, {
    provider: 'proxy-smart',
    model: 'proxy-reasoner',
    effort: 'high',
  });

  // 2. Dark theme on existing proxy session (Composer ExecutionPanel) + Fork dialog (ReplyModelPicker)
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
  });
  await page.getByText('Seed Proxy Session').first().click();
  await page.getByTestId('composer-exec-trigger').waitFor();
  await assertNoHorizontalOverflow(page, 'desktop dark session');

  // Open Composer ExecutionPanel: shows effort pills on proxy session
  await page.getByTestId('composer-exec-trigger').click();
  const compPanel = page.getByTestId('execution-panel');
  await compPanel.waitFor();
  const compEfforts = compPanel.getByRole('group', { name: '思考深度' });
  await compEfforts.waitFor();
  await compEfforts.getByRole('button', { name: '很高' }).click();
  await page.keyboard.press('Escape');

  await page.getByTestId('reply-input').fill('Reply with xhigh effort');
  await page.getByTestId('send').click();
  await page.waitForTimeout(300);
  assert.equal(fx.sentPayloads.at(-1)?.settings?.effort, 'xhigh');

  // Switch model in proxy session to Proxy Plain -> effort hidden & omitted on send
  await page.getByTestId('composer-exec-trigger').click();
  await compPanel.waitFor();
  await compPanel.getByRole('button', { name: 'Proxy Plain' }).click();
  assert.equal(await compEfforts.count(), 0);
  await page.keyboard.press('Escape');

  await page.getByTestId('reply-input').fill('Reply on plain model');
  await page.getByTestId('send').click();
  await page.waitForTimeout(300);
  assert.equal(fx.sentPayloads.at(-1)?.settings?.model, 'proxy-plain');
  assert.equal(fx.sentPayloads.at(-1)?.settings?.effort, undefined);

  // 3. Fork from native session to Smart Proxy using ForkProviderDialog + ReplyModelPicker
  await page.getByText('Seed Native Session').first().click();
  await page.getByTestId('composer-exec-trigger').waitFor();
  await page.getByTestId('composer-exec-trigger').click();
  await page.getByTestId('execution-panel').getByTestId('provider-option-proxy-smart').click();

  const forkDialog = page.getByTestId('fork-provider-dialog');
  await forkDialog.waitFor();
  await forkDialog.getByTestId('fork-model-picker').getByRole('button').click();
  const forkEfforts = page.getByRole('region', { name: '思考深度' });
  await forkEfforts.waitFor();
  await forkEfforts.getByRole('button', { name: '很高' }).click();
  await page.keyboard.press('Escape');

  await forkDialog.getByTestId('fork-confirm-btn').click();
  await page.waitForTimeout(300);
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.provider, 'proxy-smart');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.effort, 'xhigh');

  // 4. Mobile 390x844 (light & dark): verify no overflow and effort tab works cleanly
  for (const theme of ['light', 'dark'] as const) {
    const mobile = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await mobile.addInitScript(
      ({ tkn, mode }) => {
        sessionStorage.setItem('ai-pier.token', tkn);
        localStorage.setItem('ai-pier.theme', mode);
      },
      { tkn: fx.token, mode: theme },
    );
    t.after(() => mobile.close());
    const mobilePage = await mobile.newPage();
    mobilePage.setDefaultTimeout(9000);
    await mobilePage.goto(fx.url + '/');
    await openMobileCompose(mobilePage);
    await mobilePage.getByTestId('new-session-exec-trigger').click();
    const mPanel = mobilePage.getByTestId('execution-panel');
    await mPanel.waitFor();
    await mPanel.getByTestId('provider-option-proxy-smart').click();
    // Switch to the mobile effort/permission tab
    const effortTab = mPanel.getByRole('tab', { name: /深度与权限|思考深度/ });
    await effortTab.waitFor();
    await effortTab.click();
    await mPanel.getByRole('group', { name: '思考深度' }).waitFor();
    const panelBox = await mPanel.boundingBox();
    assert.ok(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 391);
    await assertNoHorizontalOverflow(mobilePage, `mobile ${theme} panel`);
    await mobilePage.keyboard.press('Escape');
  }
});
