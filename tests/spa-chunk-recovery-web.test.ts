import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
const RELOAD_GUARD_KEY = 'ai-pier.chunk-reload-guard';

test(
  'SPA chunk recovery, view-level AppErrorBoundary isolation, and WebUpdateBanner 4-quadrant checks',
  { timeout: 120_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-spa-chunk-recovery-'));
    const journal = new SendJournal(stateDir);
    const devices = new DevicesStore(stateDir, 'spa-chunk-recovery-hub');
    const hub = new DeviceHub(devices);
    const app = buildServer({
      service: new PierService([], () => true),
      journal,
      hub,
      webRoot: webDistDir,
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await app.close();
      devices.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    // Verify daemon exposes consistent webBuildId across /healthz and /api/devices + X-Pier-Web-Build.
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { webBuildId?: string };
    assert.ok(healthJson.webBuildId && healthJson.webBuildId.length >= 8);
    assert.equal(healthRes.headers.get('x-pier-web-build'), healthJson.webBuildId);

    const devicesRes = await fetch(`${baseUrl}/api/devices`, {
      headers: { Authorization: `Bearer ${journal.token}` },
    });
    assert.equal(devicesRes.status, 200);
    const devicesJson = (await devicesRes.json()) as { webBuildId?: string };
    assert.equal(devicesJson.webBuildId, healthJson.webBuildId);
    assert.equal(devicesRes.headers.get('x-pier-web-build'), healthJson.webBuildId);

    const actualBuildId = healthJson.webBuildId;

    // -------------------------------------------------------------------------
    // Scenario A1: Upgraded server + stale lazy chunk -> auto-reloads ONCE and recovers cleanly.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      let pageLoads = 0;
      let staleInterceptActive = false;

      page.on('load', () => {
        pageLoads += 1;
      });

      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (staleInterceptActive) {
          if (url.pathname === '/') {
            if (req.resourceType() !== 'document') {
              const resp = await route.fetch();
              const text = await resp.text();
              await route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: text.replace(actualBuildId, 'upgraded-build-v2'),
              });
              return;
            }
            staleInterceptActive = false;
            await route.continue();
            return;
          }
          if (/\/assets\/chunk-[^/]+\.js$/.test(url.pathname)) {
            await route.fulfill({
              status: 404,
              contentType: 'application/json',
              body: JSON.stringify({ error: { code: 'not_found', message: 'stale chunk' } }),
            });
            return;
          }
        }
        await route.continue();
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const pluginsBtn = page.locator('button[aria-label="插件管理"]');
      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });

      const loadsBeforeClick = pageLoads;
      staleInterceptActive = true;

      const reloadPromise = page.waitForEvent('load', { timeout: 15_000 });
      await pluginsBtn.click();
      await reloadPromise;

      // Verify exactly one automatic reload occurred and cooldown lock was written.
      assert.equal(pageLoads - loadsBeforeClick, 1);
      const guardRaw = await page.evaluate((key) => sessionStorage.getItem(key), RELOAD_GUARD_KEY);
      assert.ok(guardRaw && guardRaw.includes('upgraded-build-v2'));

      // After reload, clicking Plugins opens cleanly with zero blank screen.
      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });
      await pluginsBtn.click();
      await page.locator('main.workspace-page h1').waitFor({ state: 'visible', timeout: 10_000 });
      assert.equal(await page.locator('[data-testid="app-error-boundary"]').count(), 0);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario A2: Cooldown lock already active -> falls back to AppErrorBoundary (no reload loop).
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      let pageLoads = 0;
      let staleInterceptActive = false;

      page.on('load', () => {
        pageLoads += 1;
      });

      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (staleInterceptActive) {
          if (url.pathname === '/' && req.resourceType() !== 'document') {
            const resp = await route.fetch();
            const text = await resp.text();
            await route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: text.replace(actualBuildId, 'upgraded-build-v2'),
            });
            return;
          }
          if (/\/assets\/chunk-[^/]+\.js$/.test(url.pathname)) {
            await route.fulfill({
              status: 404,
              contentType: 'application/json',
              body: JSON.stringify({ error: { code: 'not_found', message: 'stale chunk' } }),
            });
            return;
          }
        }
        await route.continue();
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const pluginsBtn = page.locator('button[aria-label="插件管理"]');
      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });

      // Pre-seed the cooldown lock so auto-reload must NOT fire again.
      await page.evaluate(
        ([key, buildId]) => {
          sessionStorage.setItem(key, JSON.stringify({ buildId, at: Date.now() }));
        },
        [RELOAD_GUARD_KEY, 'upgraded-build-v2'] as const,
      );

      const loadsBeforeClick = pageLoads;
      staleInterceptActive = true;
      await pluginsBtn.click();

      const boundary = page.locator(
        'main[aria-label="插件管理"] [data-testid="app-error-boundary"][role="alert"]',
      );
      await boundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await boundary.getAttribute('data-error-kind'), 'stale-build');
      await boundary.locator('[data-testid="app-error-boundary-reload"]').waitFor({
        state: 'visible',
      });
      // Ensure no reload loop happened.
      await page.waitForTimeout(300);
      assert.equal(pageLoads, loadsBeforeClick);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B: Same-build chunk 404 -> local view ErrorBoundary isolates error, sidebar stays alive.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      let pageLoads = 0;
      let blockChunks = false;

      page.on('load', () => {
        pageLoads += 1;
      });

      await page.route('**/assets/chunk-*.js', async (route) => {
        if (!blockChunks) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'not_found', message: 'transient 404' } }),
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const pluginsBtn = page.locator('button[aria-label="插件管理"]');
      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });

      const loadsBefore = pageLoads;
      blockChunks = true;
      await pluginsBtn.click();

      const boundary = page.locator(
        'main[aria-label="插件管理"] [data-testid="app-error-boundary"][role="alert"]',
      );
      await boundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await boundary.getAttribute('data-error-kind'), 'chunk-load');
      assert.equal(pageLoads, loadsBefore);

      // Left rail and console navigation remain alive; switching back to console recovers without white screen.
      blockChunks = false;
      const consoleBtn = page
        .locator('button[aria-label="会话工作台"], button[aria-label="Session Console"]')
        .first();
      await consoleBtn.waitFor({ state: 'visible', timeout: 5_000 });
      await consoleBtn.click();
      await page.locator('.shell').waitFor({ state: 'visible', timeout: 10_000 });
      assert.equal(await page.locator('main[aria-label="插件管理"]').count(), 0);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario C: WebUpdateBanner across 4 quadrants (Light/Dark × 1440px/390px)
    // -------------------------------------------------------------------------
    const quadrants: Array<{
      name: string;
      theme: 'light' | 'dark';
      width: number;
      height: number;
    }> = [
      { name: 'light-desktop', theme: 'light', width: 1440, height: 900 },
      { name: 'dark-desktop', theme: 'dark', width: 1440, height: 900 },
      { name: 'light-mobile', theme: 'light', width: 390, height: 844 },
      { name: 'dark-mobile', theme: 'dark', width: 390, height: 844 },
    ];

    for (const q of quadrants) {
      const context = await browser.newContext({
        viewport: { width: q.width, height: q.height },
        serviceWorkers: 'block',
      });
      await context.addInitScript((theme: string) => {
        localStorage.setItem('ai-pier.theme', theme);
      }, q.theme);
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.route('**/api/devices', async (route) => {
        const resp = await route.fetch();
        const data = (await resp.json()) as Record<string, unknown>;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...data, webBuildId: 'next-build-9999' }),
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });

      const banner = page.locator('[data-testid="web-update-banner"]');
      await banner.waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('[data-testid="web-update-banner-refresh"]').waitFor({ state: 'visible' });
      const dismissBtn = page.locator('[data-testid="web-update-banner-dismiss"]');
      await dismissBtn.waitFor({ state: 'visible' });

      const metrics = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="web-update-banner"]');
        const rect = el?.getBoundingClientRect();
        return {
          theme: document.documentElement.dataset.theme,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          bannerRight: rect ? Math.ceil(rect.right) : 0,
        };
      });
      assert.equal(metrics.theme, q.theme, `${q.name}: theme mismatch`);
      assert.ok(
        metrics.scrollWidth <= metrics.innerWidth,
        `${q.name}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
      );
      assert.ok(
        metrics.bannerRight <= metrics.innerWidth,
        `${q.name}: banner overflows viewport (${metrics.bannerRight} > ${metrics.innerWidth})`,
      );
      assert.deepEqual(pageErrors, [], `${q.name}: unexpected pageerror`);
      assert.deepEqual(consoleErrors, [], `${q.name}: unexpected console error`);

      await dismissBtn.click();
      await banner.waitFor({ state: 'hidden', timeout: 5_000 });
      await context.close();
    }
  },
);
