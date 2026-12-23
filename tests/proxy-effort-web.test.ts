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

  let dynamicUpgraded = false;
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
              { id: 'none', description: 'None' },
              { id: 'minimal', description: 'Minimal' },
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
        listModels: async (opts) => {
          if (opts?.refresh && dynamicUpgraded) {
            return [
              {
                id: 'legacy-model',
                name: 'Legacy Model',
                efforts: [
                  { id: 'low', description: '' },
                  { id: 'high', description: '' },
                ],
                defaultEffort: 'low',
              },
            ];
          }
          return [{ id: 'legacy-model', name: 'Legacy Model' }];
        },
      },
      {
        // Intentionally omits defaultModel to verify implicit catalog default model still shows efforts!
        id: 'anthropic-gw',
        label: 'Anthropic Proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19997/v1',
        agents: ['claude'],
        listModels: async () => [
          {
            id: 'claude-opus-gw',
            name: 'Claude Opus GW',
            efforts: [
              { id: 'low', description: 'Low' },
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
              { id: 'max', description: 'Max' },
            ],
            defaultEffort: 'high',
          },
          {
            id: 'claude-haiku-gw',
            name: 'Claude Haiku GW',
            efforts: [],
          },
        ],
      },
    ],
  });

  const codexSessions = new Map<string, NativeSession>([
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
  const claudeSessions = new Map<string, NativeSession>([
    [
      'seed-anthropic-proxy',
      {
        nativeId: 'seed-anthropic-proxy',
        title: 'Seed Anthropic Proxy Session',
        cwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 12, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);
  const boundProviders = new Map<string, string>([
    ['codex:seed-proxy', 'proxy-smart'],
    ['claude:seed-anthropic-proxy', 'anthropic-gw'],
  ]);
  const currentModels = new Map<string, { model: string; effort?: string }>([
    ['codex:seed-proxy', { model: 'proxy-reasoner', effort: 'high' }],
    ['claude:seed-anthropic-proxy', { model: 'claude-opus-gw', effort: 'high' }],
  ]);

  const createdPayloads: Array<{ agent: string; settings?: ReplySettings; text: string }> = [];
  const sentPayloads: Array<{ agent: string; id: string; settings?: ReplySettings; text: string }> =
    [];
  const forkedPayloads: Array<{
    agent: string;
    id: string;
    settings?: ReplySettings;
    text?: string;
  }> = [];

  const makeAdapter = (
    agent: 'codex' | 'claude',
    wireApi: 'openai-responses' | 'anthropic-messages',
    store: Map<string, NativeSession>,
  ): Adapter => ({
    agent,
    supportedWireApis: [wireApi],
    sessionProvider: (id) => boundProviders.get(`${agent}:${id}`),
    async list() {
      return [...store.values()];
    },
    async lookup(id) {
      const s = store.get(id);
      if (!s) throw new Error('missing');
      return s;
    },
    async read(id) {
      const s = store.get(id);
      if (!s) throw new Error('missing');
      const cur = currentModels.get(`${agent}:${id}`);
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
            id: `${agent}-native-model`,
            name: `${agent} Native Model`,
            isDefault: true,
            defaultEffort: 'medium',
            efforts: [
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
            ],
          },
        ],
        current: { model: `${agent}-native-model`, effort: 'medium' },
      };
    },
    async replyModels(id) {
      const p = boundProviders.get(`${agent}:${id}`);
      if (p) {
        const cur = currentModels.get(`${agent}:${id}`);
        return providers.replyModels(p, {
          currentModel: cur?.model,
          currentEffort: cur?.effort,
        });
      }
      return {
        controls: { model: true, effort: true },
        models: [
          {
            id: `${agent}-native-model`,
            name: `${agent} Native Model`,
            isDefault: true,
            defaultEffort: 'medium',
            efforts: [{ id: 'medium', description: '' }],
          },
        ],
        current: { model: `${agent}-native-model`, effort: 'medium' },
      };
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: '请求批准', description: '执行前询问', isDefault: true },
        { id: 'read-only', label: '只读', description: '仅读取分析' },
      ];
    },
    async create(workDir, text, _images, settings) {
      createdPayloads.push({ agent, settings, text });
      const nativeId = `${agent}-created-${createdPayloads.length}`;
      if (settings?.provider && settings.provider !== 'native') {
        boundProviders.set(`${agent}:${nativeId}`, settings.provider);
      }
      if (settings?.model) {
        currentModels.set(`${agent}:${nativeId}`, {
          model: settings.model,
          effort: settings.effort,
        });
      }
      store.set(nativeId, {
        nativeId,
        title: text,
        cwd: workDir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(id, text, _images, settings) {
      sentPayloads.push({ agent, id, settings, text });
      return { nativeId: id };
    },
    async fork(id, options) {
      forkedPayloads.push({ agent, id, settings: options.settings, text: options.text });
      const forkedId = `${agent}-forked-${forkedPayloads.length}`;
      if (options.settings?.provider && options.settings.provider !== 'native') {
        boundProviders.set(`${agent}:${forkedId}`, options.settings.provider);
      }
      store.set(forkedId, {
        nativeId: forkedId,
        title: options.text || 'Forked',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: forkedId };
    },
  });

  const service = new PierService(
    [
      {
        adapter: makeAdapter('codex', 'openai-responses', codexSessions),
        source: cwd,
        label: 'Codex',
      },
      {
        adapter: makeAdapter('claude', 'anthropic-messages', claudeSessions),
        source: cwd,
        label: 'Claude',
      },
    ],
    () => true,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({
    service,
    journal,
    providers,
    webRoot: resolve('apps/web/dist'),
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  return {
    url,
    token: journal.token,
    cwd,
    createdPayloads,
    sentPayloads,
    forkedPayloads,
    upgradeLegacyGateway: () => {
      dynamicUpgraded = true;
    },
  };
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

test('Proxy reasoning effort UI works for openai-responses and anthropic-messages across NewSession, Composer, Fork, refresh, light/dark, and 390px mobile', async (t) => {
  const fx = await createWebFixture(t);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());

  // 1. Desktop 1440x900 (light & dark): NewSession + refresh + Composer + Fork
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

  // Zero native <select> elements in the execution panel
  await page.getByTestId('new-session-exec-trigger').click();
  const panel = page.getByTestId('execution-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('select').count(), 0);

  // 1a. OpenAI Responses proxy (Codex): pick Smart Proxy -> verify mainstream tiers -> pick xhigh -> switch to plain hides & clears
  await panel.getByTestId('exec-runtime-codex').click();
  await panel.getByTestId('provider-option-proxy-smart').click();
  const effortGroup = panel.getByRole('group', { name: '思考深度' });
  await effortGroup.waitFor();
  for (const label of ['无', '极低', '低', '中', '高', '很高']) {
    assert.equal(await effortGroup.getByRole('button', { name: label, exact: true }).count(), 1);
  }
  await effortGroup.getByRole('button', { name: '很高', exact: true }).click();
  assert.match((await page.getByTestId('new-session-exec-trigger').textContent()) ?? '', /很高/);

  // Switch to non-reasoning model proxy-plain -> effort cleared & effort section hidden
  await panel.getByRole('button', { name: 'Proxy Plain' }).click();
  assert.equal(await effortGroup.count(), 0);
  assert.doesNotMatch(
    (await page.getByTestId('new-session-exec-trigger').textContent()) ?? '',
    /很高|高|中|低/,
  );

  // Legacy proxy starts without efforts -> click refresh button after upstream upgrades -> efforts appear!
  await panel.getByTestId('provider-option-proxy-legacy').click();
  assert.equal(await effortGroup.count(), 0);
  fx.upgradeLegacyGateway();
  await panel.getByRole('button', { name: '刷新模型列表' }).click();
  await effortGroup.waitFor();
  assert.equal(await effortGroup.getByRole('button', { name: '高', exact: true }).count(), 1);

  // 1b. Anthropic Messages proxy (Claude, WITHOUT defaultModel!) -> effort selector STILL appears immediately!
  await panel.getByTestId('exec-runtime-claude').click();
  await panel.getByTestId('provider-option-anthropic-gw').click();
  await effortGroup.waitFor();
  assert.equal(await effortGroup.getByRole('button', { name: '最高', exact: true }).count(), 1);
  await effortGroup.getByRole('button', { name: '最高', exact: true }).click();
  assert.match((await page.getByTestId('new-session-exec-trigger').textContent()) ?? '', /最高/);

  // Switch to non-reasoning Claude Haiku GW -> effort hidden & cleared
  await panel.getByRole('button', { name: 'Claude Haiku GW' }).click();
  assert.equal(await effortGroup.count(), 0);

  // Switch back to Claude Opus GW and pick '最高' (max) then create session
  await panel.getByRole('button', { name: 'Claude Opus GW' }).click();
  await effortGroup.waitFor();
  await effortGroup.getByRole('button', { name: '最高', exact: true }).click();
  await page.keyboard.press('Escape');

  await page.getByTestId('home-prompt').fill('Create anthropic proxy session with max effort');
  await page.getByTestId('home-send').click();
  await page
    .waitForFunction(
      () => location.pathname.includes('/sessions/') || location.hash.includes('created'),
      {
        timeout: 8_000,
      },
    )
    .catch(() => {});
  assert.equal(fx.createdPayloads.length, 1);
  assert.equal(fx.createdPayloads[0].agent, 'claude');
  assert.deepEqual(fx.createdPayloads[0].settings, {
    provider: 'anthropic-gw',
    model: 'claude-opus-gw',
    effort: 'max',
  });

  // 2. Dark theme: existing Anthropic proxy session bottom bar (Composer ExecutionPanel)
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
  });
  await page.getByText('Seed Anthropic Proxy Session').first().click();
  await page.getByTestId('composer-exec-trigger').waitFor();
  await assertNoHorizontalOverflow(page, 'desktop dark anthropic session');

  await page.getByTestId('composer-exec-trigger').click();
  const compPanel = page.getByTestId('execution-panel');
  await compPanel.waitFor();
  assert.equal(await compPanel.locator('select').count(), 0);
  const compEfforts = compPanel.getByRole('group', { name: '思考深度' });
  await compEfforts.waitFor();
  await compEfforts.getByRole('button', { name: '最高', exact: true }).click();
  await page.keyboard.press('Escape');

  await page.getByTestId('reply-input').fill('Reply on anthropic proxy with max effort');
  await page.getByTestId('send').click();
  await page.waitForTimeout(300);
  assert.equal(fx.sentPayloads.at(-1)?.agent, 'claude');
  assert.equal(fx.sentPayloads.at(-1)?.settings?.effort, 'max');

  // 3. Existing OpenAI Responses proxy session bottom bar (Composer ExecutionPanel)
  await page.getByText('Seed Proxy Session').first().click();
  await page.getByTestId('composer-exec-trigger').waitFor();
  await page.getByTestId('composer-exec-trigger').click();
  await compPanel.waitFor();
  await compEfforts.waitFor();
  await compEfforts.getByRole('button', { name: '很高', exact: true }).click();
  await page.keyboard.press('Escape');

  await page.getByTestId('reply-input').fill('Reply with xhigh effort');
  await page.getByTestId('send').click();
  await page.waitForTimeout(300);
  assert.equal(fx.sentPayloads.at(-1)?.agent, 'codex');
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

  // 4. Fork from native session to Smart Proxy using ForkProviderDialog + ReplyModelPicker
  await page.getByText('Seed Native Session').first().click();
  await page.getByTestId('composer-exec-trigger').waitFor();
  await page.getByTestId('composer-exec-trigger').click();
  await page.getByTestId('execution-panel').getByTestId('provider-option-proxy-smart').click();

  const forkDialog = page.getByTestId('fork-provider-dialog');
  await forkDialog.waitFor();
  assert.equal(await forkDialog.locator('select').count(), 0);
  await forkDialog.getByTestId('fork-model-picker').getByRole('button').click();
  const forkEfforts = page.getByRole('region', { name: '思考深度' });
  await forkEfforts.waitFor();
  await forkEfforts.getByRole('button', { name: '很高', exact: true }).click();
  await page.keyboard.press('Escape');

  await forkDialog.getByTestId('fork-confirm-btn').click();
  await page.waitForTimeout(300);
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.provider, 'proxy-smart');
  assert.equal(fx.forkedPayloads.at(-1)?.settings?.effort, 'xhigh');

  // 5. Mobile 390x844 (light & dark): verify no overflow and effort tab works cleanly for both protocols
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
    await mPanel.getByRole('tab', { name: '运行时' }).click();
    await mPanel.getByTestId('exec-runtime-claude').click();
    await mPanel.getByRole('tab', { name: /通道与模型|模型/ }).click();
    await mPanel.getByTestId('provider-option-anthropic-gw').click();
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
