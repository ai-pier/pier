import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';

const PROMPT_ZH =
  '帮我安全重启 AI Pier 让刚更新的插件和运行时生效（执行 pier connect --restart），确认恢复在线后告诉我';
const PROMPT_EN =
  'Please safely restart AI Pier so the newly updated plugins and runtimes take effect (run pier connect --restart), and tell me once it is back online.';

const SHOT_DIR = join(tmpdir(), 'pier-restart-e2e-shots');

type Scope = 'plugin' | 'runtime';
type Outcome = { kind: 'abort' } | { kind: 'http'; status: number } | { kind: 'recovered' };

interface Harness {
  state: string;
  journal: SendJournal;
  server: Awaited<ReturnType<typeof buildServer>>;
  base: string;
  restartCalls: { count: number };
}

async function startHarness(capable: boolean): Promise<Harness> {
  const state = await mkdtemp(join(tmpdir(), 'pier-restart-web-'));
  const journal = new SendJournal(state);
  const restartCalls = { count: 0 };
  const server = buildServer({
    journal,
    service: new PierService([], () => true),
    webRoot: resolve('apps/web/dist'),
    ...(await loadPluginHost(state, {})),
    pluginManagement: async () => ({ plugins: [], sources: [], restartRequired: true }),
    runtimeManagement: async () => ({ entries: [], restartRequired: true }),
    ...(capable
      ? {
          canSelfRestart: true,
          triggerRestart: async () => {
            restartCalls.count += 1;
          },
        }
      : {}),
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  return { state, journal, server, base, restartCalls };
}

async function stopHarness(harness: Harness): Promise<void> {
  await harness.server.close();
  await rm(harness.state, { recursive: true, force: true });
}

function tokenUrl(base: string, token: string, lang?: string): string {
  const query = lang ? '/?view=plugins&lang=' + lang : '/?view=plugins';
  return base + query + '#token=' + encodeURIComponent(token);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, label + ' overflowed horizontally by ' + overflow + 'px');
}

// Simulates a detached restart: one aborted connection, one 503, then a healthy
// snapshot that reports restartRequired=false. Requests before the restart is
// armed pass through to the real server (which also decorates canSelfRestart).
async function installOutageSimulation(page: Page) {
  const armed: Record<Scope, boolean> = { plugin: false, runtime: false };
  const index: Record<Scope, number> = { plugin: 0, runtime: 0 };
  const script: Record<Scope, Outcome[]> = {
    plugin: [{ kind: 'abort' }, { kind: 'http', status: 503 }, { kind: 'recovered' }],
    runtime: [{ kind: 'abort' }, { kind: 'http', status: 503 }, { kind: 'recovered' }],
  };

  await page.route(/\/api\/(plugin-management|runtime-management)(?:\?|$)/, async (route) => {
    const scope: Scope = /\/api\/runtime-management(?:\?|$)/.test(route.request().url())
      ? 'runtime'
      : 'plugin';
    if (!armed[scope]) {
      await route.continue();
      return;
    }
    const outcome = script[scope][index[scope]];
    if (outcome) index[scope] += 1;
    if (!outcome || outcome.kind === 'recovered') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          scope === 'plugin'
            ? { plugins: [], sources: [], restartRequired: false, canSelfRestart: true }
            : { entries: [], restartRequired: false, canSelfRestart: true },
        ),
      });
      return;
    }
    if (outcome.kind === 'abort') {
      await route.abort('aborted');
      return;
    }
    await route.fulfill({
      status: outcome.status,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'unavailable', message: 'restarting' } }),
    });
  });

  return {
    arm(scope: Scope): void {
      armed[scope] = true;
      index[scope] = 0;
    },
  };
}

async function launchBrowser(t: { after: (fn: () => void) => void }): Promise<Browser> {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  return browser;
}

async function openZhPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  return page;
}

test(
  'plugin tab: one-click restart survives disconnect/503 and banner auto-clears',
  { timeout: 90_000 },
  async (t) => {
    const browser = await launchBrowser(t);
    const harness = await startHarness(true);
    t.after(() => stopHarness(harness));
    const page = await openZhPage(browser);
    const simulation = await installOutageSimulation(page);

    await page.goto(tokenUrl(harness.base, harness.journal.token));
    await page.getByRole('main', { name: '插件管理' }).waitFor();
    const banner = page.getByTestId('restart-apply-banner');
    await banner.waitFor();

    const postResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/workspace/restart'),
    );
    await banner.getByTestId('restart-now-button').click();
    assert.equal((await postResponse).status(), 202);
    await banner.getByText('正在重启服务以应用变更，请稍候…').waitFor({ state: 'visible' });
    await mkdir(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: join(SHOT_DIR, 'capable-plugin-waiting.png') });
    simulation.arm('plugin');

    await banner.waitFor({ state: 'detached', timeout: 30_000 });
    assert.equal(harness.restartCalls.count, 1);
    await assertNoHorizontalOverflow(page, 'plugin recovered desktop');
  },
);

test(
  'runtime tab: one-click restart survives disconnect/503 and clears the tab alert dot',
  { timeout: 90_000 },
  async (t) => {
    const browser = await launchBrowser(t);
    const harness = await startHarness(true);
    t.after(() => stopHarness(harness));
    const page = await openZhPage(browser);
    const simulation = await installOutageSimulation(page);

    await page.goto(tokenUrl(harness.base, harness.journal.token));
    await page.getByRole('main', { name: '插件管理' }).waitFor();
    await page
      .getByRole('tablist', { name: '管理分类' })
      .getByRole('tab', { name: '运行时' })
      .click();
    await page.getByTestId('runtime-tab-alert').waitFor();

    const banner = page.getByTestId('restart-apply-banner');
    await banner.waitFor();
    const postResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/workspace/restart'),
    );
    await banner.getByTestId('restart-now-button').click();
    assert.equal((await postResponse).status(), 202);
    await banner.getByText('正在重启服务以应用变更，请稍候…').waitFor({ state: 'visible' });
    simulation.arm('runtime');

    await banner.waitFor({ state: 'detached', timeout: 30_000 });
    await page.getByTestId('runtime-tab-alert').waitFor({ state: 'hidden' });
    assert.equal(harness.restartCalls.count, 1);
    await assertNoHorizontalOverflow(page, 'runtime recovered desktop');
  },
);

test(
  'manual mode: copy is the primary action with exact bilingual prompts and no overflow',
  { timeout: 90_000 },
  async (t) => {
    const browser = await launchBrowser(t);
    const harness = await startHarness(false);
    t.after(() => stopHarness(harness));

    const context = await browser.newContext({
      locale: 'zh-CN',
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    await page.goto(tokenUrl(harness.base, harness.journal.token));
    await page.getByRole('main', { name: '插件管理' }).waitFor();
    const banner = page.getByTestId('restart-apply-banner');
    await banner.waitFor();

    // Unverifiable/foreground mode never offers the in-page restart action.
    assert.equal(await banner.getByTestId('restart-now-button').count(), 0);
    assert.match((await banner.textContent()) ?? '', /前台启动或容器托管/);
    const copyButton = banner.getByTestId('restart-copy-prompt');
    assert.ok(await copyButton.evaluate((el) => el.classList.contains('btn-primary')));
    await banner.getByText('pier connect --restart', { exact: true }).waitFor();

    await copyButton.click();
    await copyButton.getByText('已复制').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), PROMPT_ZH);

    await mkdir(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: join(SHOT_DIR, 'manual-plugin-desktop-light.png') });

    await assertNoHorizontalOverflow(page, 'manual plugin desktop light');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(180);
    await assertNoHorizontalOverflow(page, 'manual plugin 390 light');
    await page.screenshot({ path: join(SHOT_DIR, 'manual-plugin-390-light.png') });

    await page.getByTestId('mobile-tab-more').click();
    await page.getByTestId('mobile-more-page').waitFor();
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    await page.goBack();
    await page.locator('.app-frame[data-mobile-layer="view"]').waitFor();
    await page.waitForTimeout(180);
    await assertNoHorizontalOverflow(page, 'manual plugin 390 dark');
    await page.screenshot({ path: join(SHOT_DIR, 'manual-plugin-390-dark.png') });

    // The same honest manual banner exists on the runtime tab and stays bounded.
    await page
      .getByRole('tablist', { name: '管理分类' })
      .getByRole('tab', { name: '运行时' })
      .click();
    const runtimeBanner = page.getByTestId('restart-apply-banner');
    await runtimeBanner.waitFor();
    assert.equal(await runtimeBanner.getByTestId('restart-now-button').count(), 0);
    assert.ok(
      await runtimeBanner
        .getByTestId('restart-copy-prompt')
        .evaluate((el) => el.classList.contains('btn-primary')),
    );
    await assertNoHorizontalOverflow(page, 'manual runtime 390 dark');

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(180);
    await assertNoHorizontalOverflow(page, 'manual runtime desktop dark');

    // English locale renders the English prompt and copies it verbatim.
    const enContext = await browser.newContext({
      locale: 'en-US',
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const enPage = await enContext.newPage();
    enPage.setDefaultTimeout(10_000);
    await enPage.goto(tokenUrl(harness.base, harness.journal.token, 'en'));
    await enPage.getByRole('main', { name: 'Plugins' }).waitFor();
    const enBanner = enPage.getByTestId('restart-apply-banner');
    await enBanner.waitFor();
    const enCopy = enBanner.getByTestId('restart-copy-prompt');
    assert.match((await enCopy.textContent()) ?? '', /Copy prompt for Agent/);
    await enCopy.click();
    await enCopy.getByText('Copied').waitFor();
    assert.equal(await enPage.evaluate(() => navigator.clipboard.readText()), PROMPT_EN);
    await enContext.close();
  },
);
