import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
const RELOAD_GUARD_KEY = 'ai-pier.chunk-reload-guard';

function makeSeedAdapter(): Adapter {
  const s1: NativeSession = {
    nativeId: '11111111-1111-4111-8111-111111111111',
    cwd: '/tmp/pier-chunk-demo',
    title: 'Primary Session',
    updatedAt: '2026-12-29T10:00:00.000Z',
  };
  const s2: NativeSession = {
    nativeId: '22222222-2222-4222-8222-222222222222',
    cwd: '/tmp/pier-chunk-demo',
    title: 'Secondary Session',
    updatedAt: '2026-12-29T10:01:00.000Z',
  };
  return {
    agent: 'codex',
    async list() {
      return [s1, s2];
    },
    async lookup(nativeId) {
      return nativeId === s2.nativeId ? s2 : s1;
    },
    async read(nativeId) {
      const target = nativeId === s2.nativeId ? s2 : s1;
      return {
        session: target,
        access: { mode: 'reply' },
        messages: [
          {
            id: `m-${nativeId}`,
            role: 'assistant',
            text:
              nativeId === s1.nativeId
                ? 'Inspect [README.md](file:///tmp/pier-chunk-demo/README.md) for details.'
                : 'Secondary session is healthy.',
            timestamp: target.updatedAt,
          },
        ],
        approvals: [],
      };
    },
    async send() {
      throw new Error('send not used in chunk-recovery test');
    },
  };
}

test(
  'SPA chunk recovery, draft protection, modal/side-pane isolation, showcase boundary, and 4-quadrant banner',
  { timeout: 150_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-spa-chunk-recovery-'));
    const journal = new SendJournal(stateDir);
    const devices = new DevicesStore(stateDir, 'spa-chunk-recovery-hub');
    const hub = new DeviceHub(devices);
    const app = buildServer({
      service: new PierService([{ source: 'codex', adapter: makeSeedAdapter() }], () => true),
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

      assert.equal(pageLoads - loadsBeforeClick, 1);
      // Since reloaded document still had actualBuildId (not upgraded-build-v2), transition lock stays intact.
      const guardRaw = await page.evaluate((key) => sessionStorage.getItem(key), RELOAD_GUARD_KEY);
      assert.ok(
        guardRaw && guardRaw.includes(actualBuildId) && guardRaw.includes('upgraded-build-v2'),
      );

      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });
      await pluginsBtn.click();
      await page.locator('main.workspace-page h1').waitFor({ state: 'visible', timeout: 10_000 });
      assert.equal(await page.locator('[data-testid="app-error-boundary"]').count(), 0);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario A2 (P1-2 & P1-4): Persistent transition lock prevents repeat reload and exposes only Refresh (no futile Retry).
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

      await page.addInitScript(
        ([key, fromBuild, toBuild]) => {
          sessionStorage.setItem(key, JSON.stringify({ fromBuild, toBuild }));
        },
        [RELOAD_GUARD_KEY, actualBuildId, 'upgraded-build-v2'] as const,
      );

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const pluginsBtn = page.locator('button[aria-label="插件管理"]');
      await pluginsBtn.waitFor({ state: 'visible', timeout: 15_000 });

      // Boot on the old document must NOT clear the fromBuild -> toBuild transition lock.
      const stillLocked = await page.evaluate(
        (key) => sessionStorage.getItem(key),
        RELOAD_GUARD_KEY,
      );
      assert.ok(stillLocked && stillLocked.includes('upgraded-build-v2'));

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
      // P1-2: No futile in-place Retry button for ESM module load failures.
      assert.equal(await boundary.locator('[data-testid="app-error-boundary-retry"]').count(), 0);
      await page.waitForTimeout(300);
      assert.equal(pageLoads, loadsBeforeClick);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario A3 (P1-1): Unsaved ephemeral draft blocks auto-reload and preserves user input.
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
        // Force /api/access 503 so workspace enters unverified ephemeral in-memory draft mode.
        if (url.pathname === '/api/access') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'unavailable', message: 'access unavailable' } }),
          });
          return;
        }
        if (staleInterceptActive) {
          if (url.pathname === '/' && req.resourceType() !== 'document') {
            const resp = await route.fetch();
            const text = await resp.text();
            await route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: text.replace(actualBuildId, 'upgraded-build-v3'),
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

      // Type into the new-session composer to create an unsaved ephemeral in-memory draft.
      const composer = page.locator('textarea, .cm-content[contenteditable="true"]').first();
      await composer.waitFor({ state: 'visible', timeout: 15_000 });
      await composer.click();
      await page.keyboard.type('draft-marker-p1-safe');
      await page.waitForTimeout(150);

      const loadsBefore = pageLoads;
      staleInterceptActive = true;
      await pluginsBtn.click();

      const boundary = page.locator(
        'main[aria-label="插件管理"] [data-testid="app-error-boundary"][role="alert"]',
      );
      await boundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await boundary.getAttribute('data-error-kind'), 'stale-build');
      assert.equal(await boundary.getAttribute('data-unsaved-drafts'), 'true');
      assert.equal(pageLoads, loadsBefore);

      // Switching back to console preserves the user's unsaved ephemeral draft intact.
      staleInterceptActive = false;
      await page.locator('button[aria-label="会话工作台"]').click();
      const restoredText = await page
        .locator('textarea, .cm-content[contenteditable="true"]')
        .first()
        .evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : (el.textContent ?? '')));
      assert.ok(restoredText.includes('draft-marker-p1-safe'));
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B1 (P1-3): Devices dialog chunk 404 renders modal overlay without squeezing .app-main; Escape closes cleanly.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      let blockChunks = false;

      await page.route('**/assets/chunk-*.js', async (route) => {
        if (!blockChunks) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'not_found', message: 'dialog chunk 404' } }),
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const devicesBtn = page.locator('button[aria-label="设备"]');
      await devicesBtn.waitFor({ state: 'visible', timeout: 15_000 });
      // Wait for initial home view chunks to settle so blocking only hits the Devices dialog chunk.
      await page
        .locator('textarea, .cm-content[contenteditable="true"]')
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 });

      blockChunks = true;
      await devicesBtn.click();

      const modalBoundary = page.locator(
        '[data-testid="app-error-boundary"][data-boundary-variant="modal"][role="alert"]',
      );
      await modalBoundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await modalBoundary.getAttribute('data-error-kind'), 'chunk-load');
      // P1-2: Refresh is the primary action; no futile Retry button.
      assert.equal(
        await modalBoundary.locator('[data-testid="app-error-boundary-retry"]').count(),
        0,
      );
      // P1-3: .app-main width must stay intact (> 500px), never compressed to 0px.
      const mainWidth = await page.evaluate(
        () => document.querySelector('.app-main')?.getBoundingClientRect().width ?? 0,
      );
      assert.ok(mainWidth > 500, `expected .app-main width > 500, got ${mainWidth}`);

      // Escape dismisses the modal error boundary cleanly and leaves the workspace interactive.
      blockChunks = false;
      await page.keyboard.press('Escape');
      await modalBoundary.waitFor({ state: 'hidden', timeout: 5_000 });

      // Other dialogs (e.g. Model Providers) still open cleanly afterwards.
      await page.locator('button[aria-label="模型通道"]').click();
      await page.locator('[role="dialog"]').first().waitFor({ state: 'visible', timeout: 10_000 });
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B2 (P1-3 & P2-1): SidePaneHost 404 keeps main thread width intact; CodeMirror 404 produces 0 unhandled rejections.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      let blockNextChunks = false;

      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.route('**/assets/chunk-*.js', async (route) => {
        if (!blockNextChunks) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'not_found', message: 'sidepane chunk 404' } }),
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      // Open Primary Session first so SessionThreadPane is loaded.
      const primaryItem = page.locator('.session-item', { hasText: 'Primary Session' }).first();
      await primaryItem.waitFor({ state: 'visible', timeout: 15_000 });
      await primaryItem.click();
      const fileLink = page.locator('button, a', { hasText: 'README.md' }).first();
      await fileLink.waitFor({ state: 'visible', timeout: 15_000 });

      // Now block subsequent lazy chunks (SidePaneHost / CodeMirror) and open the file in side pane.
      blockNextChunks = true;
      await fileLink.click();

      const sideBoundary = page.locator(
        '[data-testid="app-error-boundary"][data-boundary-variant="side-pane"][role="alert"]',
      );
      await sideBoundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await sideBoundary.getAttribute('data-error-kind'), 'chunk-load');

      // Main thread area must remain wide and usable (> 400px), never squeezed to 0px.
      const threadWidth = await page.evaluate(
        () =>
          document.querySelector('.shell-workspace .thread')?.getBoundingClientRect().width ?? 0,
      );
      assert.ok(threadWidth > 400, `expected main thread width > 400, got ${threadWidth}`);

      // Open a normal modal dialog (Model Providers) above the failed side pane -> Escape must close
      // ONLY the normal dialog while leaving the underlying side-pane error boundary untouched.
      blockNextChunks = false;
      await page.locator('button[aria-label="模型通道"]').click();
      const normalDialog = page.locator('[role="dialog"]').first();
      await normalDialog.waitFor({ state: 'visible', timeout: 10_000 });
      await page.keyboard.press('Escape');
      await normalDialog.waitFor({ state: 'hidden', timeout: 5_000 });
      assert.equal(await sideBoundary.isVisible(), true);

      // Now trigger a modal error boundary (Devices chunk 404) on top of the failed side pane ->
      // pressing Escape ONCE must close ONLY the topmost modal error boundary, NOT the side pane.
      blockNextChunks = true;
      await page.locator('button[aria-label="设备"]').click();
      const modalBoundary = page.locator(
        '[data-testid="app-error-boundary"][data-boundary-variant="modal"][role="alert"]',
      );
      await modalBoundary.waitFor({ state: 'visible', timeout: 15_000 });
      await page.keyboard.press('Escape');
      await modalBoundary.waitFor({ state: 'hidden', timeout: 5_000 });
      assert.equal(await sideBoundary.isVisible(), true);

      // Without manually dismissing the failed side pane, directly click Secondary Session ->
      // failed side pane must auto-close with zero leftover error boundary.
      blockNextChunks = false;
      await page.locator('.session-item', { hasText: 'Secondary Session' }).first().click();
      await page.getByText('Secondary session is healthy.').waitFor({
        state: 'visible',
        timeout: 10_000,
      });
      await sideBoundary.waitFor({ state: 'hidden', timeout: 5_000 });
      assert.equal(await page.locator('[data-testid="app-error-boundary"]').count(), 0);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B3 (P2-1): CodeMirror prewarm/load 404 yields 0 unhandledrejection / pageerror and falls back to plain textarea.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      let unhandledRejections = 0;

      await page.addInitScript(() => {
        (window as unknown as { __unhandledCount?: number }).__unhandledCount = 0;
        window.addEventListener('unhandledrejection', () => {
          (window as unknown as { __unhandledCount?: number }).__unhandledCount =
            ((window as unknown as { __unhandledCount?: number }).__unhandledCount ?? 0) + 1;
        });
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // Intercept only the CodeMirror lazy chunk (identified by its stable `cm-scroller` class marker).
      let interceptedCodeMirror = 0;
      await page.route('**/assets/chunk-*.js', async (route) => {
        const resp = await route.fetch();
        const body = await resp.text();
        if (body.includes('cm-scroller')) {
          interceptedCodeMirror += 1;
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'not_found', message: 'codemirror 404' } }),
          });
          return;
        }
        await route.fulfill({
          status: resp.status(),
          contentType: 'application/javascript; charset=utf-8',
          body,
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      const primaryItem = page.locator('.session-item', { hasText: 'Primary Session' }).first();
      await primaryItem.waitFor({ state: 'visible', timeout: 15_000 });
      await primaryItem.click();
      const plainTextarea = page.locator('.composer textarea').first();
      await plainTextarea.waitFor({ state: 'visible', timeout: 15_000 });
      await plainTextarea.fill('plain-fallback-ok');
      assert.equal(await plainTextarea.inputValue(), 'plain-fallback-ok');
      await page.waitForTimeout(300);

      assert.ok(interceptedCodeMirror >= 1, 'expected CodeMirror chunk interception');
      unhandledRejections = await page.evaluate(
        () => (window as unknown as { __unhandledCount?: number }).__unhandledCount ?? 0,
      );
      assert.equal(unhandledRejections, 0);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B4 (P1-5): Showcase /examples/ lazy entry failure lands inside fullscreen AppErrorBoundary (not stuck skeleton) + custom --base injects pier-base.
    // -------------------------------------------------------------------------
    {
      const customBaseDir = await mkdtemp(join(tmpdir(), 'pier-base-meta-'));
      t.after(() => rm(customBaseDir, { recursive: true, force: true }));
      const built = spawnSync(
        process.execPath,
        ['build.mjs', customBaseDir, '--base', '/pier/', '--no-sourcemaps'],
        { cwd: webDir, encoding: 'utf8', timeout: 50_000 },
      );
      assert.equal(built.status, 0, built.stderr);
      const baseHtml = await readFile(join(customBaseDir, 'index.html'), 'utf8');
      assert.ok(baseHtml.includes('<meta name="pier-base" content="/pier/" />'));
      assert.ok(baseHtml.includes('<meta name="pier-web-build" content="'));

      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();

      let interceptedDemoEntry = 0;
      await page.route('**/assets/chunk-*.js', async (route) => {
        const resp = await route.fetch();
        const body = await resp.text();
        if (body.includes('pier-demo-extensions')) {
          interceptedDemoEntry += 1;
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'not_found', message: 'demo chunk 404' } }),
          });
          return;
        }
        await route.fulfill({
          status: resp.status(),
          contentType: 'application/javascript; charset=utf-8',
          body,
        });
      });

      await page.goto(`${baseUrl}/examples/`, { waitUntil: 'domcontentloaded' });
      const fsBoundary = page.locator(
        '[data-testid="app-error-boundary"][data-boundary-variant="fullscreen"][role="alert"]',
      );
      await fsBoundary.waitFor({ state: 'visible', timeout: 15_000 });
      assert.ok(interceptedDemoEntry >= 1, 'expected DemoWorkspaceEntry chunk interception');
      assert.equal(await fsBoundary.getAttribute('data-error-kind'), 'chunk-load');
      await context.close();
    }

    // -------------------------------------------------------------------------
    // Scenario B5 (P2-3): Disabled localStorage/sessionStorage boots cleanly without uncaught pageerror.
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new Error('localStorage disabled by browser policy');
          },
        });
        Object.defineProperty(window, 'sessionStorage', {
          get() {
            throw new Error('sessionStorage disabled by browser policy');
          },
        });
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.locator('button[aria-label="插件管理"]').waitFor({
        state: 'visible',
        timeout: 15_000,
      });
      assert.deepEqual(pageErrors, []);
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
