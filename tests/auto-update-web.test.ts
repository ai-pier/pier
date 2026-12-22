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

test('AutoUpdateSettings works at 390px in light & dark themes and CommandBar shows gentle update badge', async (t) => {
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
        ],
        hasUpdate: true,
        errors: [],
      };
    },
    triggerUpgrade: async () => {
      applyCount += 1;
    },
  });

  // Pre-seed a known pending update so the Settings entry badge is visible immediately.
  writeAutoUpdateState(stateDir, {
    ...readAutoUpdateState(stateDir),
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
    phase: 'update_available',
  });

  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    webRoot: webDistDir,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: scheduler,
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

  // 1. Desktop check: gentle update badge on Settings rail button, zero modal popups
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const desktopErrors: string[] = [];
  desktop.on('pageerror', (err) => desktopErrors.push(err.message));
  await desktop.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
  await desktop.locator('[data-testid="settings-update-badge"]').waitFor({ timeout: 10_000 });
  assert.equal(await desktop.locator('[role="dialog"]').count(), 0);
  await desktop.close();
  assert.deepEqual(desktopErrors, []);

  // 2. Narrow 390px check in light & dark modes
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

  // Verify required copy, version, and pending extension list
  const text = await section.innerText();
  assert.ok(text.includes('闲时自动更新'));
  assert.ok(text.includes('空闲无任务自动升级并重启，失败自动回滚'));
  assert.ok(text.includes('v0.16.12'));
  assert.ok(text.includes('v0.16.13'));
  assert.ok(text.includes('@acme/plugin-demo'));

  // Light mode 390px horizontal overflow check
  const lightOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(lightOverflow <= 1, `390px light mode overflowed by ${lightOverflow}px`);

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
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(checkCount >= 1);

  // Switch to dark theme and verify 390px layout + contrast cleanly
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

  // Click Update & restart now (no window.confirm, triggers POST /apply -> 202)
  // P2-1: Intercept recovery poll so first response reports currentVersion=0.16.13 while phase is still 'updating'
  // (simulating the 2s verify window) -> UI MUST NOT declare success yet; only once phase='idle' +
  // lastUpgradedVersion='0.16.13' + lastUpgradedAt arrives does it report completion!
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

  // Wait for first poll (phase='updating' with version already 0.16.13): MUST NOT show recovered yet!
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 1900));
  assert.equal(recoveryPolls >= 1, true);
  if (recoveryPolls === 1) {
    assert.equal((await section.innerText()).includes('更新重启已完成'), false);
  }

  // Wait for second poll (persisted completed reconciliation): NOW shows recovered!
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
