import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierService } from '../../../packages/core/src/service.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createNotifyPlugin } from '../src/index.ts';

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((next) => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ai-pier.theme', next);
  }, theme);
  await page.waitForTimeout(80);
}

async function assertWarningGeometry(page: Page, label: string): Promise<void> {
  const banner = page.getByTestId('notify-silent-gap-warning');
  await banner.waitFor({ state: 'visible', timeout: 8_000 });
  const text = (await banner.textContent()) ?? '';
  assert.match(text, /已开启待拍板告警，但当前无活跃外推通道，离线期间无法触达/);

  const metrics = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="notify-silent-gap-warning"]');
    const panel = document.querySelector('[data-testid="notify-settings-panel"]');
    if (!el || !panel) return null;
    const rect = el.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bannerRightOverflow: rect.right - panelRect.right,
      bannerWidth: rect.width,
      bannerHeight: rect.height,
      color: style.color,
      backgroundColor: style.backgroundColor,
    };
  });
  assert.ok(metrics, `[${label}] warning banner must be rendered`);
  assert.ok(
    metrics.horizontalOverflow <= 1,
    `[${label}] unexpected horizontal overflow: ${metrics.horizontalOverflow}px`,
  );
  assert.ok(
    metrics.bannerRightOverflow <= 1.5,
    `[${label}] warning banner clipped past settings panel: ${metrics.bannerRightOverflow}px`,
  );
  assert.ok(
    metrics.bannerWidth > 100 && metrics.bannerHeight >= 28,
    `[${label}] warning banner collapsed: ${metrics.bannerWidth}x${metrics.bannerHeight}`,
  );
}

test(
  'Notify settings panel renders silent-gap warning cleanly across desktop/390px and light/dark themes, and clears once an active channel is bound',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-notify-silent-gap-web-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const journal = new SendJournal(dir);
    const events = new EventStore(dir);
    const server = buildServer({
      journal,
      events,
      service: new PierService([], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [createNotifyPlugin({ feishu: { env: {} } })],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      authorization: `Bearer ${journal.token}`,
      'content-type': 'application/json',
    };

    const openNotifySettings = async (page: Page) => {
      await page.goto(`${base}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
      const notifyRow = page.getByTestId('plugin-notify');
      await notifyRow.waitFor({ state: 'visible', timeout: 10_000 });
      await notifyRow.getByRole('button', { name: '配置' }).click();
      await page
        .getByTestId('notify-settings-panel')
        .waitFor({ state: 'visible', timeout: 10_000 });
    };

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    // 1. Desktop 1280x860 Light & Dark
    const desktopCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    const desktop = await desktopCtx.newPage();
    desktop.setDefaultTimeout(12_000);
    await openNotifySettings(desktop);
    await setTheme(desktop, 'light');
    await assertWarningGeometry(desktop, 'desktop-1280-light');
    await setTheme(desktop, 'dark');
    await assertWarningGeometry(desktop, 'desktop-1280-dark');
    await desktopCtx.close();

    // 2. Mobile 390x844 Light & Dark (0 overflow)
    const mobileCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobile = await mobileCtx.newPage();
    mobile.setDefaultTimeout(12_000);
    await openNotifySettings(mobile);
    await setTheme(mobile, 'light');
    await assertWarningGeometry(mobile, 'mobile-390-light');
    await setTheme(mobile, 'dark');
    await assertWarningGeometry(mobile, 'mobile-390-dark');

    // 3. Binding an active Web Push subscription clears the silent-gap warning in UI.
    const subRes = await fetch(`${base}/api/notify/subscriptions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/ui-silent-gap-check',
        keys: {
          p256dh:
            'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
          auth: 'tBHItJI5svbpez7KI4CCXg',
        },
      }),
    });
    assert.equal(subRes.status, 200);

    await openNotifySettings(mobile);
    await mobile.waitForFunction(
      () => document.querySelector('[data-testid="notify-silent-gap-warning"]') === null,
      undefined,
      { timeout: 6_000 },
    );
    await mobileCtx.close();
  },
);
