import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const MESSAGES: Message[] = Array.from({ length: 14 }, (_, i) => ({
  id: 'm' + i,
  role: i % 2 ? 'assistant' : 'user',
  text:
    i % 2
      ? '已核对日程和项目资料，下一步合并各小组方案并附上需要讨论的问题。'
      : '请整理第 ' + (i / 2 + 1) + ' 轮反馈并给出结论。',
}));

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-offline-'));
  const sessions: NativeSession[] = [
    {
      nativeId: 'lead',
      title: '离线断连体验回归会话',
      activity: { state: 'running' },
      cwd: join(dir, 'work'),
      updatedAt: new Date().toISOString(),
    },
  ];
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return sessions;
    },
    async lookup(id) {
      const record = sessions.find((s) => s.nativeId === id);
      assert.ok(record);
      return record;
    },
    async read(id) {
      return { session: await this.lookup(id), messages: MESSAGES, access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
  const service = new PierService([{ adapter, source: 'offline-regression' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    service,
    journal,
    webRoot: resolve('apps/web/dist'),
    plugins: [createMattersPlugin()],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(client);
  const matter = await matters.createMatter({ title: '离线断连回归事项' });
  const records = (await client.list()).sessions;
  const lead = records.find((s) => s.nativeId === 'lead')!.id;
  await matters.assignSessionMatter(matter.id, { sessionId: lead, role: 'coordinator' });
  return {
    home: base + '/#token=' + encodeURIComponent(journal.token) + '&session=' + lead,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
  }
  throw new Error('Timeout waiting for ' + label);
}

async function assertLayoutWithinViewport(page: import('playwright').Page, name: string) {
  const issues = await page.evaluate(() => {
    const out: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      out.push('html scrollWidth ' + document.documentElement.scrollWidth);
    }
    for (const selector of [
      '.app-main',
      '.shell-workspace',
      '.connection-banner',
      '.connection-banner-text',
      '.thread-head',
      '.composer',
      '.compose-status',
    ]) {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0) continue;
        if (rect.left < -2 || rect.right > window.innerWidth + 2) {
          out.push(selector + ' ' + Math.round(rect.left) + '..' + Math.round(rect.right));
        }
      }
    }
    return out;
  });
  assert.deepEqual(issues, [], name + ' overflow: ' + issues.join('; '));
}

async function assertToastPlacement(page: import('playwright').Page, width: number, name: string) {
  await page.evaluate(() => {
    const frame = document.querySelector('.app-frame');
    const toast = document.createElement('div');
    toast.className = 'matter-error-toast';
    toast.setAttribute('data-testid', 'injected-toast-layout-probe');
    toast.innerHTML =
      '<p class="matter-error-toast-title">同步事项列表失败，正在重试</p>' +
      '<p class="matter-error-toast-detail">网络连接中断，请检查网络后重试</p>';
    frame?.appendChild(toast);
  });
  await page.waitForTimeout(260);
  const metrics = await page.evaluate(() => {
    const toast = document.querySelector('[data-testid="injected-toast-layout-probe"]')!;
    const bar = document.querySelector('[data-running-bar]');
    const t = toast.getBoundingClientRect();
    const b = bar ? bar.getBoundingClientRect() : null;
    return {
      toast: { top: t.top, bottom: t.bottom, left: t.left, right: t.right },
      bar: b ? { top: b.top, bottom: b.bottom } : null,
    };
  });
  assert.ok(
    metrics.toast.left >= 0 && metrics.toast.right <= 1440 + 2,
    name + ' toast outside viewport ' + JSON.stringify(metrics.toast),
  );
  if (width <= 760) {
    assert.ok(
      metrics.toast.top < 120,
      name + ' mobile toast must anchor at top, got top=' + metrics.toast.top,
    );
  }
  if (metrics.bar) {
    const overlaps = !(
      metrics.toast.bottom <= metrics.bar.top + 1 || metrics.toast.top >= metrics.bar.bottom - 1
    );
    assert.equal(overlaps, false, name + ' toast overlaps RunningBar ' + JSON.stringify(metrics));
  }
  await page.evaluate(() => {
    document.querySelector('[data-testid="injected-toast-layout-probe"]')?.remove();
  });
}

test(
  'offline and reconnect UX is correct at 390x844 and 1440x900 in light and dark',
  { timeout: 300_000 },
  async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const { home } = await fixture(t);
    const screenshotDir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    for (const width of [390, 1440]) {
      for (const theme of ['light', 'dark'] as const) {
        const height = width === 390 ? 844 : 900;
        const name = width + '-' + theme;
        await t.test(name, { timeout: 120_000 }, async (sub) => {
          const page = await browser.newPage({
            viewport: { width, height },
            deviceScaleFactor: 1,
            locale: 'zh-CN',
          });
          sub.after(() => page.close());
          page.setDefaultTimeout(12_000);
          const pageErrors: string[] = [];
          page.on('pageerror', (error) => pageErrors.push(error.message));

          await page.addInitScript(
            (themeValue) => localStorage.setItem('ai-pier.theme', themeValue),
            theme,
          );
          const workspaceResponse = page.waitForResponse(
            (response) => response.url().includes('/api/matters/workspace'),
            { timeout: 20_000 },
          );
          await page.goto(home);
          await page.locator('html[data-theme="' + theme + '"]').waitFor();
          const response = await workspaceResponse;
          assert.equal(response.status(), 200, 'matters workspace bootstrap');

          await page.getByTestId('transcript').waitFor();
          await page.locator('[data-running-bar]').first().waitFor();
          await page
            .getByTestId('transcript')
            .locator('[data-message-id]:visible')
            .first()
            .waitFor();

          // Force background matters queries to fail. First prove the real
          // two-failure backoff path suppresses the toast while online (a
          // transport abort), then repeat under browser offline.
          let mattersHits = 0;
          await page.route('**/api/matters/workspace**', (route) => {
            mattersHits += 1;
            void route.abort('failed');
          });
          const triggerMattersRefetch = () =>
            page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));

          await triggerMattersRefetch();
          await waitFor(() => mattersHits >= 2, 'matters refetch plus backoff retry');
          await new Promise((resolveWait) => setTimeout(resolveWait, 700));
          assert.equal(
            await page.getByTestId('matter-error-toast').count(),
            0,
            'no matters query toast for transport failure',
          );

          await page.context().setOffline(true);

          const banner = page.getByTestId('connection-banner');
          await page.getByTestId('connection-status').waitFor();
          assert.equal(await banner.isVisible(), false, 'one short outage indicator per thread');
          await banner.waitFor({ state: 'visible' });
          await waitFor(
            async () => (await banner.getAttribute('data-kind')) === 'offline',
            'offline banner kind',
          );
          assert.equal(await page.getByTestId('connection-banner').count(), 1);
          const bannerText = (await banner.innerText()).replace(/\s+/g, ' ');
          assert.match(bannerText, /网络已断开，当前显示缓存内容/);
          assert.match(bannerText, /重试/);

          const status = page.locator('.thread-head [data-testid="connection-status"]');
          await status.waitFor({ state: 'visible' });
          assert.match((await status.innerText()).replace(/\s+/g, ''), /连接已断开/);
          assert.equal(await page.locator('.thread-head .activity-running').count(), 0);
          const statusColor = await status.evaluate((el) => getComputedStyle(el).color);
          const channels = statusColor.match(/\d+/g)!.map(Number);
          const spread = Math.max(...channels) - Math.min(...channels);
          assert.ok(spread < 60, 'disconnected badge should be muted gray, got ' + statusColor);

          const composeStatus = page.locator('.compose-status');
          await waitFor(
            async () => (await composeStatus.innerText()).includes('连接已断开，可先写草稿'),
            'composer offline draft hint',
          );

          await triggerMattersRefetch();
          await new Promise((resolveWait) => setTimeout(resolveWait, 3200));
          assert.equal(
            await page.getByTestId('matter-error-toast').count(),
            0,
            'no matters query toast while offline',
          );

          const bodyText = await page.locator('body').innerText();
          assert.doesNotMatch(bodyText, /Failed to fetch|Load failed|NetworkError/);
          assert.equal(await page.locator('.detail-error:visible').count(), 0);

          await assertLayoutWithinViewport(page, name);
          await assertToastPlacement(page, width, name);

          if (screenshotDir) {
            await page.screenshot({ path: join(screenshotDir, 'offline-' + name + '.png') });
          }

          // Retry while still offline must not error or clear the banner.
          await page.getByTestId('connection-banner-retry').click();
          await new Promise((resolveWait) => setTimeout(resolveWait, 400));
          assert.equal(await banner.isVisible(), true);

          // Restore connectivity; the retry action must bring the banner down.
          await page.unroute('**/api/matters/workspace**');
          await page.context().setOffline(false);
          await waitFor(
            async () => !(await banner.isVisible().catch(() => false)),
            'banner hide after restore',
            25_000,
          );
          assert.equal(await page.getByTestId('connection-banner').count(), 0);
          assert.equal(await page.getByTestId('connection-status').count(), 0);
          await page.locator('.thread-head .activity-running').first().waitFor({ timeout: 15_000 });

          await assertLayoutWithinViewport(page, name + '-recovered');
          assert.deepEqual(pageErrors, [], name + ' page errors: ' + pageErrors.join(' | '));
          if (screenshotDir) {
            await page.screenshot({ path: join(screenshotDir, 'recovered-' + name + '.png') });
          }
        });
      }
    }
  },
);
