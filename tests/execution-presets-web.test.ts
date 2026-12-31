import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { PierClient } from '../packages/sdk/src/index.ts';
import type {
  Adapter,
  NativeSession,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';

const catalog: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'meridian',
      name: 'Meridian',
      efforts: [{ id: 'high', description: 'Extended reasoning' }],
    },
    { id: 'atlas', name: 'Atlas', efforts: [{ id: 'max', description: 'Maximum reasoning' }] },
    { id: 'orbit', name: 'Orbit', efforts: [] },
  ],
  current: { model: 'meridian' },
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-execution-presets-web-'));
  const endpoint = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify(
        req.url?.endsWith('/models')
          ? {
              data: [
                {
                  id: 'atlas-proxy',
                  name: 'Atlas Relay',
                  capabilities: {
                    reasoning: {
                      support: 'supported',
                      efforts: ['medium', 'high'],
                      default_effort: 'medium',
                    },
                  },
                },
              ],
            }
          : { id: 'local-model' },
      ),
    );
  });
  await new Promise<void>((done) => endpoint.listen(0, '127.0.0.1', done));
  const address = endpoint.address();
  assert.ok(address && typeof address !== 'string');
  const providers = new ProviderStore(join(root, 'state'), {});
  providers.upsert({
    id: 'relay',
    label: 'Relay',
    wireApi: 'openai-responses',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    defaultModel: 'atlas-proxy',
  });
  const sessions = new Map<string, NativeSession>();
  const selections = new Map<string, ReplySettings>();
  const receivedForks: ReplySettings[] = [];
  let serial = 0;
  function create(title: string, settings?: ReplySettings, requestId: string = randomUUID()) {
    sessions.set(requestId, {
      nativeId: requestId,
      title,
      cwd: root,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, serial++)).toISOString(),
      activity: { state: 'idle' },
    });
    if (settings) selections.set(requestId, settings);
    return { nativeId: requestId };
  }
  const adapter: Adapter = {
    agent: 'sample',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      return {
        session: sessions.get(id)!,
        messages: [],
        canConfigureReply: true,
        canFork: true,
        replySelection: selections.get(id),
        access: { mode: 'reply' },
      };
    },
    sessionProvider(id) {
      return selections.get(id)?.provider;
    },
    async create(_cwd, text, _images, settings, options) {
      return create(text, settings, options?.requestId);
    },
    async fork(_id, options) {
      if (options.settings) receivedForks.push(options.settings);
      return create('Forked session', options.settings, options.requestId);
    },
    async send(id, _text, _images, settings) {
      if (settings) selections.set(id, settings);
      return { nativeId: id };
    },
    async createModels() {
      return catalog;
    },
    async replyModels(id) {
      return { ...catalog, current: selections.get(id) };
    },
    async permissionModes() {
      return [
        { id: 'read-only', label: '只读', description: '读取工作区文件' },
        {
          id: 'full-access',
          label: '完全访问',
          description: '无需逐项授权',
          requiresConfirmation: true,
        },
      ];
    },
  };
  const service = new PierService([{ adapter, source: 'sample-fixture' }], () => true);
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal, providers, webRoot: resolve('apps/web/dist') });
  t.after(async () => {
    await app.close();
    await new Promise<void>((done) => endpoint.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    base,
    root,
    token: journal.token,
    client: new PierClient({ baseUrl: base, token: journal.token }),
    receivedForks,
  };
}

async function browserPage(
  browser: Browser,
  token: string,
  theme: 'light' | 'dark',
  width: number,
  height: number,
) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width, height },
    hasTouch: width < 600,
    isMobile: width < 600,
  });
  await context.addInitScript(
    ({ token, theme }) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.theme', theme);
    },
    { token, theme },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const nativeDialogs: string[] = [];
  page.on('dialog', (dialog) => {
    nativeDialogs.push(dialog.message());
    void dialog.dismiss();
  });
  return { page, context, nativeDialogs };
}

async function launchpad(page: Page, base: string, cwd: string) {
  await page.goto(base + '/#compose=1');
  const home = page.getByTestId('home-composer');
  await page.waitForFunction(() => {
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid=new-session-exec-trigger]',
    );
    return trigger && !trigger.disabled;
  });
  await home.getByTestId('home-env-summary').click();
  const envPanel = home.getByTestId('home-env-panel');
  await envPanel.waitFor({ state: 'visible' });
  const directory = envPanel.getByLabel('本机工作目录');
  await directory.fill(cwd);
  await directory.press('Escape');
  assert.equal(await directory.inputValue(), cwd);
  await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
  await envPanel.waitFor({ state: 'hidden' });
  return home;
}

function preset(page: Page, text: RegExp) {
  return page.getByTestId('execution-presets').getByRole('button', { name: text });
}

async function openFork(page: Page, base: string, sessionId: string) {
  await page.goto(base + '/#session=' + encodeURIComponent(sessionId));
  await page.getByTestId('composer-exec-trigger').click();
  await page.getByTestId('provider-option-relay').click();
  const dialog = page.getByTestId('fork-provider-dialog');
  await dialog.waitFor();
  return dialog;
}

test(
  'Chromium learns, reapplies, pins and removes presets, instant-caches models and refreshes explicitly',
  { timeout: 90_000 },
  async (t) => {
    const { base, root, token, client, receivedForks } = await fixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    const contexts: BrowserContext[] = [];
    t.after(async () => {
      for (const context of contexts) await context.close();
      await browser.close();
    });
    const primary = await browserPage(browser, token, 'light', 1440, 900);
    contexts.push(primary.context);
    const { page, nativeDialogs } = primary;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const home = await launchpad(page, base, root);
    const trigger = home.getByTestId('new-session-exec-trigger');
    await trigger.hover();
    await page.waitForFunction(() =>
      Object.keys(localStorage).some((key) => key.startsWith('pier:model-catalog:v4:')),
    );
    await trigger.click();
    const panel = page.getByTestId('execution-panel');
    await panel.getByRole('button', { name: 'Atlas', exact: true }).click();
    await panel.getByRole('button', { name: '最高', exact: true }).click();
    await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
    const confirmDialog = page.getByTestId('permission-confirm-dialog');
    await confirmDialog.waitFor();
    assert.equal(await confirmDialog.getAttribute('role'), 'alertdialog');
    assert.equal(await confirmDialog.getAttribute('aria-modal'), 'true');
    await confirmDialog.getByTestId('permission-confirm-dialog-cancel').click();
    await confirmDialog.waitFor({ state: 'detached' });
    assert.equal(
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).getAttribute('aria-checked'),
      'false',
    );
    await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
    await confirmDialog.waitFor();
    await confirmDialog.getByTestId('permission-confirm-dialog-confirm').click();
    await confirmDialog.waitFor({ state: 'detached' });
    assert.equal(
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).getAttribute('aria-checked'),
      'true',
    );
    await panel.getByRole('button', { name: '完成配置' }).click();
    assert.deepEqual((await client.executionPresets()).presets, []);
    await home.locator('.cm-content').fill('Prepare the design review');
    const recorded = page.waitForResponse(
      (response) => response.url().endsWith('/execution-presets/record') && response.ok(),
    );
    await home.getByTestId('home-send').click();
    await recorded;
    const [learned] = (await client.executionPresets()).presets;
    assert.equal(learned.model, 'atlas');
    assert.equal(learned.modelLabel, 'Atlas');
    assert.equal(learned.effort, 'max');
    assert.equal(learned.permissionMode, 'full-access');
    await page.waitForURL(/session=/);
    const sessionId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session')!;

    const relay = await client.recordExecutionPreset({
      agent: 'sample',
      providerId: 'relay',
      providerLabel: 'Relay',
      model: 'atlas-proxy',
      modelLabel: 'Atlas Relay',
      permissionMode: 'read-only',
      effort: 'high',
    });
    assert.equal(relay.presets.length, 2);
    await page.reload();
    const fork = await openFork(page, base, sessionId);
    // Regression: multiple long preset chips inside ForkProviderDialog must wrap cleanly
    // across desktop and 390px narrow viewports in light & dark themes with zero right-edge clipping.
    const longPreset = await client.recordExecutionPreset({
      agent: 'sample',
      providerId: 'relay',
      providerLabel: 'Relay Gateway Long Label',
      model: 'atlas-proxy',
      modelLabel: 'Atlas Proxy Reasoning Long Model',
      permissionMode: 'full-access',
      effort: 'high',
    });
    const longPresetId = longPreset.presets.find((item) =>
      item.modelLabel?.includes('Long Model'),
    )!.id;
    for (const [vw, vh, theme] of [
      [1440, 900, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const { page: forkPage, context: forkCtx } = await browserPage(browser, token, theme, vw, vh);
      try {
        const dialog = await openFork(forkPage, base, sessionId);
        await dialog.getByRole('button', { name: /Relay Gateway Long Label/ }).waitFor();
        const geometry = await dialog.evaluate((el) => {
          const dialogRect = el.getBoundingClientRect();
          const root = el.querySelector<HTMLElement>('.execution-presets')!;
          const track = el.querySelector<HTMLElement>('.execution-presets-track')!;
          const chips = [...el.querySelectorAll<HTMLElement>('.execution-preset')].map((chip) => {
            const r = chip.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, width: r.width };
          });
          return {
            dialogLeft: dialogRect.left,
            dialogRight: dialogRect.right,
            fadeRight: root.getAttribute('data-fade-right'),
            flexWrap: getComputedStyle(track).flexWrap,
            trackScrollWidth: track.scrollWidth,
            trackClientWidth: track.clientWidth,
            docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
            chips,
          };
        });
        assert.equal(geometry.flexWrap, 'wrap', JSON.stringify(geometry));
        assert.equal(geometry.fadeRight, 'false', JSON.stringify(geometry));
        assert.equal(geometry.docOverflow, false, JSON.stringify(geometry));
        assert.ok(
          geometry.trackScrollWidth <= geometry.trackClientWidth + 1,
          JSON.stringify(geometry),
        );
        assert.ok(geometry.chips.length >= 3, JSON.stringify(geometry));
        for (const chip of geometry.chips) {
          assert.ok(
            chip.left >= geometry.dialogLeft - 1 && chip.right <= geometry.dialogRight + 1,
            JSON.stringify({ vw, theme, chip, geometry }),
          );
        }
      } finally {
        await forkCtx.close();
      }
    }
    await client.deleteExecutionPreset(longPresetId);
    await fork.getByRole('button', { name: /Relay.*Atlas Relay/ }).click();
    const forkRecord = page.waitForResponse(
      (response) => response.url().endsWith('/execution-presets/record') && response.ok(),
    );
    await fork.getByTestId('fork-confirm-btn').click();
    await forkRecord;
    assert.equal(receivedForks[0].effort, 'high');
    assert.equal(receivedForks[0].permissionMode, 'read-only');

    await page.evaluate(() => localStorage.removeItem('ai-pier.last-permission.sample'));
    await launchpad(page, base, root);
    await preset(page, /Atlas · 最高/).click();
    await confirmDialog.waitFor();
    await confirmDialog.getByTestId('permission-confirm-dialog-cancel').click();
    await confirmDialog.waitFor({ state: 'detached' });
    assert.doesNotMatch((await trigger.getAttribute('title')) ?? '', /完全访问/);
    await preset(page, /Atlas · 最高/).click();
    await confirmDialog.waitFor();
    await confirmDialog.getByTestId('permission-confirm-dialog-confirm').click();
    await confirmDialog.waitFor({ state: 'detached' });
    await page.waitForFunction(() =>
      document
        .querySelector('[data-testid=new-session-exec-trigger]')
        ?.textContent?.toLowerCase()
        .includes('atlas'),
    );
    assert.match((await trigger.getAttribute('title')) ?? '', /Atlas.*最高.*完全访问/);
    await trigger.click();
    await panel.getByRole('button', { name: /Atlas · 最高/ }).click();
    await panel.waitFor({ state: 'hidden' });

    // Fully remount the Web client and hold the new transport request. Only the persisted browser
    // catalog can render these models while the response is still blocked.
    let releaseModels!: () => void;
    const heldModels = new Promise<void>((done) => {
      releaseModels = done;
    });
    let normalRequest = false;
    await page.route('**/create-models?**', async (route) => {
      if (!new URL(route.request().url()).searchParams.has('refresh')) {
        normalRequest = true;
        await heldModels;
      }
      await route.continue().catch(() => undefined);
    });
    await launchpad(page, base, root);
    await page.reload();
    await trigger.click();
    await panel.getByRole('button', { name: 'Atlas', exact: true }).waitFor();
    assert.equal(normalRequest, true);
    assert.equal(await panel.getByText('正在读取可用模型…').count(), 0);
    const refresh = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get('refresh') === '1' && response.ok(),
    );
    await panel.getByRole('button', { name: '刷新模型列表' }).click();
    await refresh;
    releaseModels();
    await panel.getByRole('button', { name: '完成配置' }).click();

    // The session panel can bookmark its active configuration and remove a different preset.
    await page.goto(base + '/#session=' + encodeURIComponent(sessionId));
    await page.getByTestId('composer-exec-trigger').click();
    const pinResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        response.url().includes('/execution-presets/') &&
        response.ok(),
    );
    await panel.getByRole('button', { name: '收藏当前' }).click();
    await pinResponse;
    const pinned = (await client.executionPresets()).presets.find(({ id }) => id === learned.id);
    assert.equal(pinned?.pinned, true);
    const chip = panel.locator('.execution-preset').filter({ hasText: 'Atlas Relay' });
    await chip.hover();
    await chip.getByRole('button', { name: '组合操作' }).click();
    await chip.getByRole('button', { name: '删除' }).click();
    await chip.waitFor({ state: 'detached' });

    const alternative = await client.recordExecutionPreset({
      agent: 'sample',
      model: 'meridian',
      modelLabel: 'Meridian',
      effort: 'high',
      permissionMode: 'read-only',
    });
    const replyPreset = alternative.presets.find((item) => item.model === 'meridian')!;
    await page.reload();
    await page.getByTestId('composer-exec-trigger').click();
    await panel.getByRole('button', { name: /Meridian.*高.*只读/ }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.locator('.cm-content').fill('Run the review checks');
    const replyRecord = page.waitForResponse(
      (response) => response.url().endsWith('/execution-presets/record') && response.ok(),
    );
    await page.getByTestId('send').click();
    await replyRecord;
    const replied = (await client.executionPresets()).presets.find(
      ({ id }) => id === replyPreset.id,
    );
    assert.equal(replied?.useCount, 2);
    await client.deleteExecutionPreset(replyPreset.id);

    const evidence = process.env.PIER_EXECUTION_PRESET_EVIDENCE;
    if (evidence) {
      await client.recordExecutionPreset({
        agent: 'sample',
        providerId: 'relay',
        providerLabel: 'Relay',
        model: 'atlas-proxy',
        modelLabel: 'Atlas Relay',
        permissionMode: 'read-only',
      });
      await mkdir(evidence, { recursive: true });
      for (const [width, height] of [
        [390, 844],
        [1440, 900],
      ]) {
        for (const theme of ['light', 'dark'] as const) {
          const { page: visual, context } = await browserPage(browser, token, theme, width, height);
          try {
            const viewport = width + 'x' + height + '-' + theme;
            const screenshot = async (name: string) => {
              assert.equal(await visual.locator('html').getAttribute('data-theme'), theme);
              assert.ok(
                await visual.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
              );
              await visual.screenshot({
                path: join(evidence, name + '-' + viewport + '.png'),
                animations: 'disabled',
              });
            };
            await launchpad(visual, base, '/usr/src');
            await preset(visual, /Atlas · 最高/).click();
            const visualConfirm = visual.getByTestId('permission-confirm-dialog');
            await visualConfirm.waitFor();
            await visualConfirm.getByTestId('permission-confirm-dialog-confirm').click();
            await visualConfirm.waitFor({ state: 'detached' });
            await visual.waitForFunction(() =>
              document
                .querySelector('[data-testid=new-session-exec-trigger]')
                ?.textContent?.toLowerCase()
                .includes('atlas'),
            );
            assert.equal(await preset(visual, /Atlas · 最高/).getAttribute('aria-pressed'), 'true');
            await screenshot('new-session');
            await visual.getByTestId('new-session-exec-trigger').click();
            await visual
              .getByTestId('execution-panel')
              .getByRole('button', { name: 'Atlas', exact: true })
              .waitFor();
            await screenshot('execution-panel');
            await openFork(visual, base, sessionId);
            await preset(visual, /Atlas Relay/).waitFor();
            await screenshot('fork-provider');
          } finally {
            await context.close();
          }
        }
      }
    }
    assert.deepEqual(nativeDialogs, []);
    assert.deepEqual(errors, []);
  },
);

test(
  'ExecutionPanel stays within short mobile & desktop viewports with zero block overlap and reachable full-access mode',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-exec-panel-mobile-clip-'));
    const codexCatalog: ReplyModels = {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3-Astra',
          isDefault: true,
          efforts: [
            { id: 'low', description: '低' },
            { id: 'medium', description: '中' },
            { id: 'high', description: '高' },
            { id: 'xhigh', description: '很高' },
            { id: 'max', description: '最高' },
            { id: 'ultra', description: '超高' },
            { id: 'continuous', description: '持续' },
          ],
        },
      ],
      current: { model: 'gpt-6.3-astra', effort: 'xhigh' },
    };
    const adapter: Adapter = {
      agent: 'codex',
      supportedWireApis: ['openai-responses'],
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not found');
      },
      async read() {
        throw new Error('not found');
      },
      async create() {
        return { nativeId: 's1' };
      },
      async send() {
        return { nativeId: 's1' };
      },
      async createModels() {
        return codexCatalog;
      },
      async permissionModes() {
        return [
          {
            id: 'read-only',
            label: '只读模式',
            description: '在只读沙箱内运行，禁止写入文件与审批提权',
          },
          {
            id: 'ask-user',
            label: '请求批准',
            description: '在工作区内运行，超出沙箱的操作由你审批。',
          },
          {
            id: 'auto-review',
            label: '帮我批准',
            description: '在工作区内运行，超出沙箱的操作由 Codex 自动评审。',
            isDefault: true,
          },
          {
            id: 'full-access',
            label: '完全访问',
            description: '允许 Agent 执行操作，无需逐项授权。',
            requiresConfirmation: true,
          },
        ];
      },
    };
    const service = new PierService([{ adapter, source: 'codex-fixture' }], () => true);
    const journal = new SendJournal(join(root, 'state'));
    const providers = new ProviderStore(join(root, 'state'), {});
    const app = buildServer({ service, journal, providers, webRoot: resolve('apps/web/dist') });
    t.after(async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });
    await client.recordExecutionPreset({
      agent: 'codex',
      providerId: 'native',
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
      permissionMode: 'auto-review',
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const [width, height, theme] of [
      [390, 660, 'light'],
      [390, 660, 'dark'],
      [390, 480, 'light'],
      [1280, 620, 'dark'],
    ] as const) {
      const { page, context } = await browserPage(browser, journal.token, theme, width, height);
      try {
        await page.goto(base + '/#compose=1');
        await page.waitForFunction(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid=new-session-exec-trigger]',
          );
          return btn && !btn.disabled;
        });
        await page.getByTestId('new-session-exec-trigger').click();
        const panel = page.getByTestId('execution-panel');
        await panel.waitFor({ state: 'visible' });
        if (width < 760) await panel.getByRole('tab', { name: /深度与权限/ }).click();
        const fullAccess = panel.getByRole('menuitemradio', { name: /完全访问/ });
        await fullAccess.scrollIntoViewIfNeeded();

        const metrics = await page.evaluate(() => {
          const panelEl = document.querySelector('[data-testid=execution-panel]')!;
          const colEl = panelEl.querySelector('section[aria-label="思考深度、速度与权限模式"]')!;
          const [effortBlock, permBlock] = [...colEl.querySelectorAll(':scope > .exec-block')];
          const maxPillBottom = Math.max(
            ...[...effortBlock.querySelectorAll('.exec-pill')].map(
              (p) => p.getBoundingClientRect().bottom,
            ),
          );
          const permTop = permBlock.getBoundingClientRect().top;
          const items = [...colEl.querySelectorAll('[role=menuitemradio]')];
          const last = items[items.length - 1]!;
          const pr = panelEl.getBoundingClientRect();
          const lr = last.getBoundingClientRect();
          return {
            overlapPx: Math.round(maxPillBottom - permTop),
            panelClippedByVp: Math.round(pr.bottom - window.innerHeight),
            lastClippedByPanel: Math.round(lr.bottom - pr.bottom),
            lastClippedByVp: Math.round(lr.bottom - window.innerHeight),
          };
        });
        assert.ok(metrics.overlapPx <= 0, `${width}x${height}-${theme} effort overlapped perm`);
        assert.ok(metrics.panelClippedByVp <= 0, `${width}x${height}-${theme} panel overflowed vp`);
        assert.ok(metrics.lastClippedByPanel <= 0, `${width}x${height}-${theme} item clipped`);
        assert.ok(metrics.lastClippedByVp <= 0, `${width}x${height}-${theme} item offscreen`);

        await fullAccess.click();
        await page.getByTestId('permission-confirm-dialog-confirm').click();
        assert.equal(await fullAccess.getAttribute('aria-checked'), 'true');
      } finally {
        await context.close();
      }
    }
  },
);
