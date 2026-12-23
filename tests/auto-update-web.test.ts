import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createAutoUpdateScheduler } from '../apps/daemon/src/auto-update-scheduler.ts';
import {
  writeAutoUpdateState,
  readAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

test('AutoUpdateCountdownBanner + AutoUpdateSettings work at desktop & 390px in light/dark themes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-au-web-'));
  const stateDir = join(root, 'state');
  const npmEntry = join(root, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(root, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  let applyCount = 0;
  let checkCount = 0;
  const scheduler = createAutoUpdateScheduler({
    stateDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    checkUpdatesImpl: async () => {
      checkCount += 1;
      return {
        checkedAt: new Date().toISOString(),
        cliLatest: '0.16.13',
        cliUpdateAvailable: true,
        pendingExtensions: [
          {
            kind: 'plugin',
            id: 'demo-ext',
            packageName: '@acme/plugin-demo',
            currentVersion: '0.5.4',
            latestVersion: '0.5.5',
            registry: 'https://registry.example.test/',
          },
          {
            kind: 'provider-extension',
            id: 'demo-gateway',
            packageName: '@example/provider-gateway',
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            registry: 'https://registry.example.test/',
          },
        ],
        hasUpdate: true,
        errors: [],
      };
    },
    triggerUpgrade: async () => {
      applyCount += 1;
    },
  });

  const seedScheduled = () => {
    writeAutoUpdateState(stateDir, {
      ...readAutoUpdateState(stateDir),
      enabled: true,
      mode: 'countdown',
      countdownSec: 60,
      lastCheckedAt: new Date().toISOString(),
      lastKnownLatest: '0.16.13',
      pendingExtensions: [
        {
          kind: 'plugin',
          id: 'demo-ext',
          packageName: '@acme/plugin-demo',
          currentVersion: '0.5.4',
          latestVersion: '0.5.5',
          registry: 'https://registry.example.test/',
        },
      ],
      phase: 'scheduled',
      scheduledApplyAt: new Date(Date.now() + 55_000).toISOString(),
      snoozedUntil: null,
      skippedVersions: [],
    });
  };
  seedScheduled();

  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    webRoot: webDistDir,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: scheduler,
    policy: {
      resolvePrincipal: async (req) => {
        const header = (req as { headers?: Record<string, string | undefined> }).headers
          ?.authorization;
        if (header === 'Bearer non-admin-user') return { id: 'user-1', role: 'user' };
        return undefined;
      },
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Desktop (1280x800): non-blocking top countdown banner + Settings badge, zero modal popups, snooze hides banner
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const desktopErrors: string[] = [];
  desktop.on('pageerror', (err) => desktopErrors.push(err.message));
  await desktop.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  await desktop.locator('[data-testid="settings-update-badge"]').waitFor({ timeout: 10_000 });
  const desktopBanner = desktop.locator('[data-testid="auto-update-countdown-banner"]');
  await desktopBanner.waitFor({ timeout: 10_000 });
  assert.equal(await desktop.locator('[role="dialog"]').count(), 0);
  const desktopBannerText = await desktopBanner.innerText();
  assert.ok(desktopBannerText.includes('v0.16.13'));
  assert.ok(desktopBannerText.includes('秒后自动更新'));

  // Click Snooze 1h -> hits POST /api/system/auto-update/defer with { minutes: 60 } and banner disappears immediately
  const snoozeRes = desktop.waitForResponse(
    (res) =>
      res.request().method() === 'POST' && res.url().includes('/api/system/auto-update/defer'),
  );
  await desktop.locator('[data-testid="auto-update-banner-snooze"]').click();
  const snoozeResp = await snoozeRes;
  const reqBody = snoozeResp.request().postDataJSON() as { minutes?: number };
  assert.equal(reqBody.minutes, 60);
  assert.equal(snoozeResp.status(), 200);
  await desktopBanner.waitFor({ state: 'detached', timeout: 5_000 });
  assert.ok(readAutoUpdateState(stateDir).snoozedUntil);
  assert.equal(readAutoUpdateState(stateDir).scheduledApplyAt, null);
  await desktop.close();
  assert.deepEqual(desktopErrors, []);

  // P1-7: Non-admin user and demo mode MUST NOT request /api/system/auto-update or mount banner
  seedScheduled();
  const nonAdminPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const nonAdminAuRequests: string[] = [];
  nonAdminPage.on('request', (req) => {
    if (req.url().includes('/api/system/auto-update')) nonAdminAuRequests.push(req.url());
  });
  await nonAdminPage.goto(`${baseUrl}/#token=${encodeURIComponent('non-admin-user')}`);
  await nonAdminPage.waitForTimeout(800);
  assert.equal(
    nonAdminAuRequests.length,
    0,
    'non-admin user must never call /api/system/auto-update',
  );
  assert.equal(
    await nonAdminPage.locator('[data-testid="auto-update-countdown-banner"]').count(),
    0,
  );
  await nonAdminPage.close();

  const demoPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const demoAuRequests: string[] = [];
  demoPage.on('request', (req) => {
    if (req.url().includes('/api/system/auto-update')) demoAuRequests.push(req.url());
  });
  await demoPage.goto(`${baseUrl}/examples/`);
  await demoPage.waitForTimeout(800);
  assert.equal(demoAuRequests.length, 0, 'demo mode must never call /api/system/auto-update');
  assert.equal(await demoPage.locator('[data-testid="auto-update-countdown-banner"]').count(), 0);
  await demoPage.close();

  // P2-9: When defer request fails, optimistically hidden banner reappears with error alert
  const errPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await errPage.route('**/api/system/auto-update/defer', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal_error', message: 'defer failed' } }),
    });
  });
  await errPage.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  const errBanner = errPage.locator('[data-testid="auto-update-countdown-banner"]');
  await errBanner.waitFor({ timeout: 10_000 });
  await errPage.locator('[data-testid="auto-update-banner-snooze"]').click();
  await errPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="auto-update-countdown-banner"]')
        ?.getAttribute('data-state') === 'error',
    undefined,
    { timeout: 5_000 },
  );
  await errPage.close();

  // 2. Narrow 390px mobile: countdown banner layout, zero overflow, >= 44px button targets, skip version works
  seedScheduled();
  const mobileBannerPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const mobileErrors: string[] = [];
  mobileBannerPage.on('pageerror', (err) => mobileErrors.push(err.message));
  await mobileBannerPage.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  const mobileBanner = mobileBannerPage.locator('[data-testid="auto-update-countdown-banner"]');
  await mobileBanner.waitFor({ timeout: 10_000 });

  const mobileMetrics = await mobileBannerPage.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const heights = Array.from(document.querySelectorAll('.auto-update-banner-btn')).map((el) =>
      Math.round(el.getBoundingClientRect().height),
    );
    return { overflow, heights };
  });
  assert.ok(mobileMetrics.overflow <= 1, `390px banner overflowed by ${mobileMetrics.overflow}px`);
  assert.equal(mobileMetrics.heights.length, 3);
  for (const h of mobileMetrics.heights) {
    assert.ok(h >= 44, `390px banner button height ${h}px must be >= 44px`);
  }

  // Click Skip version -> hits POST /api/system/auto-update/defer with { skipVersion: true } and banner disappears
  const skipRes = mobileBannerPage.waitForResponse(
    (res) =>
      res.request().method() === 'POST' && res.url().includes('/api/system/auto-update/defer'),
  );
  await mobileBannerPage.locator('[data-testid="auto-update-banner-skip"]').click();
  const skipResp = await skipRes;
  const skipBody = skipResp.request().postDataJSON() as { skipVersion?: boolean };
  assert.equal(skipBody.skipVersion, true);
  assert.equal(skipResp.status(), 200);
  await mobileBanner.waitFor({ state: 'detached', timeout: 5_000 });
  assert.ok(readAutoUpdateState(stateDir).skippedVersions.includes('0.16.13'));
  await mobileBannerPage.close();
  assert.deepEqual(mobileErrors, []);

  // 3. Settings page at 390px in light & dark themes: mode switch, countdownSec selector, check, apply recovery
  writeAutoUpdateState(stateDir, {
    ...readAutoUpdateState(stateDir),
    enabled: false,
    mode: 'countdown',
    countdownSec: 60,
    lastCheckedAt: new Date().toISOString(),
    lastKnownLatest: '0.16.13',
    pendingExtensions: [
      {
        kind: 'plugin',
        id: 'demo-ext',
        packageName: '@acme/plugin-demo',
        currentVersion: '0.5.4',
        latestVersion: '0.5.5',
        registry: 'https://registry.example.test/',
      },
      {
        kind: 'provider-extension',
        id: 'demo-gateway',
        packageName: '@example/provider-gateway',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        registry: 'https://registry.example.test/',
      },
    ],
    phase: 'update_available',
    scheduledApplyAt: null,
    snoozedUntil: null,
    skippedVersions: [],
  });

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/?view=settings#token=${encodeURIComponent(journal.token)}`);
  const section = page.locator('[data-testid="auto-update-settings"]');
  await section.waitFor({ timeout: 10_000 });

  // No native <select> and no auto-focused text input (mobile keyboard guard)
  assert.equal(await section.locator('select').count(), 0);
  const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
  assert.notEqual(activeTag, 'INPUT');
  assert.notEqual(activeTag, 'TEXTAREA');

  const text = await section.innerText();
  assert.ok(text.includes('自动更新'));
  assert.ok(text.includes('预告倒计时（推荐）'));
  assert.ok(text.includes('仅空闲时更新'));
  assert.ok(text.includes('v0.16.12'));
  assert.ok(text.includes('v0.16.13'));
  assert.ok(text.includes('@acme/plugin-demo'));
  assert.ok(text.includes('@example/provider-gateway'));
  assert.ok(text.includes('模型网关扩展'));

  // Verify English locale renders "Provider extension" cleanly at 390px with zero overflow
  const enPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await enPage.goto(`${baseUrl}/?view=settings&lang=en#token=${encodeURIComponent(journal.token)}`);
  const enSection = enPage.locator('[data-testid="auto-update-settings"]');
  await enSection.waitFor({ timeout: 10_000 });
  const enText = await enSection.innerText();
  assert.ok(enText.includes('Provider extension'));
  assert.ok(enText.includes('@example/provider-gateway'));
  const enOverflow = await enPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(enOverflow <= 1, `390px en mode overflowed by ${enOverflow}px`);
  await enPage.close();

  // Light mode 390px horizontal overflow check
  const lightOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(lightOverflow <= 1, `390px light mode overflowed by ${lightOverflow}px`);

  // Switch countdownSec to 120s and verify persistence
  await page.locator('[data-testid="setting-auto-update-countdown-120"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="setting-auto-update-countdown-120"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  assert.equal(readAutoUpdateState(stateDir).countdownSec, 120);

  // Switch mode to idle and back to countdown
  await page.locator('[data-testid="setting-auto-update-mode-idle"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="setting-auto-update-mode-idle"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  assert.equal(readAutoUpdateState(stateDir).mode, 'idle');

  await page.locator('[data-testid="setting-auto-update-mode-countdown"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="setting-auto-update-mode-countdown"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  assert.equal(readAutoUpdateState(stateDir).mode, 'countdown');

  // Toggle enabled switch and verify persistence
  const toggle = page.locator('[data-testid="setting-auto-update-enabled"]');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await toggle.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="setting-auto-update-enabled"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  assert.equal(readAutoUpdateState(stateDir).enabled, true);

  // Click Check now
  await page.locator('[data-testid="auto-update-check-btn"]').click();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(checkCount >= 1);

  // Switch to dark theme and verify 390px layout + contrast cleanly (including banner!)
  seedScheduled();
  await page.getByRole('button', { name: '外观' }).click();
  await page.locator('label', { hasText: '深色' }).click();
  await page.getByRole('button', { name: '常规' }).click();
  await section.waitFor();
  const darkCheck = await page.evaluate(() => {
    const theme = document.documentElement.dataset.theme;
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const card = document.querySelector('.auto-update-card');
    const title = document.querySelector('#setting-auto-update-enabled-title');
    return {
      theme,
      overflow,
      cardBg: card ? getComputedStyle(card).backgroundColor : '',
      titleColor: title ? getComputedStyle(title).color : '',
    };
  });
  assert.equal(darkCheck.theme, 'dark');
  assert.ok(darkCheck.overflow <= 1, `390px dark mode overflowed by ${darkCheck.overflow}px`);
  assert.notEqual(darkCheck.cardBg, darkCheck.titleColor);

  // Click Update & restart now -> recovery polling waits for persisted completed reconciliation
  let recoveryPolls = 0;
  await page.route('**/api/system/auto-update', async (route) => {
    if (route.request().method() !== 'GET' || applyCount === 0) {
      await route.continue();
      return;
    }
    recoveryPolls += 1;
    const baseSnapshot = {
      ...readAutoUpdateState(stateDir),
      currentVersion: '0.16.13',
      eligible: true,
      ineligibleReason: null,
      ineligibleMessage: null,
      canSelfRestart: true,
      hasUpdate: false,
      expectedReturnSec: 180,
    };
    if (recoveryPolls === 1) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...baseSnapshot, phase: 'updating', lastUpgradedVersion: null }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...baseSnapshot,
        phase: 'idle',
        scheduledApplyAt: null,
        lastUpgradedVersion: '0.16.13',
        lastUpgradedAt: new Date().toISOString(),
        lastError: null,
      }),
    });
  });

  const applyReq = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().includes('/api/system/auto-update/apply'),
  );
  await page.locator('[data-testid="auto-update-apply-btn"]').click();
  await applyReq;

  await new Promise((r) => setTimeout(r, 1900));
  assert.equal(recoveryPolls >= 1, true);
  if (recoveryPolls === 1) {
    assert.equal((await section.innerText()).includes('更新重启已完成'), false);
  }

  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="auto-update-settings"]')
        ?.textContent?.includes('更新重启已完成') === true,
    undefined,
    { timeout: 10_000 },
  );
  assert.equal(applyCount, 1);
  assert.deepEqual(pageErrors, []);
});
