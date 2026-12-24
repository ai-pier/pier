import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  freshNotice,
  localNotice,
  maintenanceSchema,
  saveUpgrade,
  type UpgradeState,
} from '../apps/daemon/src/upgrade-state.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

function state(): UpgradeState {
  const startedAt = new Date().toISOString();
  return {
    kind: 'upgrade',
    phase: 'installing',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    expectedReturnSec: 180,
    startedAt,
    updatedAt: startedAt,
    activePid: process.pid,
    rollbackVersion: null,
    lastError: null,
  };
}

test('lease survives storage restart, expires on time, excludes pruning and never exposes local errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lease-'));
  let fresh: DevicesStore | undefined;
  t.after(async () => {
    fresh?.close();
    await rm(dir, { recursive: true, force: true });
  });
  saveUpgrade(dir, { ...state(), lastError: 'sensitive detail' });
  const notice = localNotice(dir)!;
  assert.ok(!JSON.stringify(notice).includes('sensitive'));
  assert.equal(maintenanceSchema.safeParse({ ...notice, expectedReturnSec: 99999 }).success, false);
  assert.equal(freshNotice(notice, Date.parse(notice.at) + 180000), undefined);
  const id = randomUUID();
  const store = new DevicesStore(dir);
  store.enroll(id, 'test node', randomUUID());
  store.setMaintenance(id, notice);
  store.close();
  fresh = new DevicesStore(dir);
  assert.deepEqual(fresh.get(id)?.maintenance, notice);
  assert.deepEqual(
    fresh.pruneOffline(0, () => false),
    [],
  );
  fresh.setMaintenance(id, { ...notice, at: new Date(0).toISOString() });
  assert.equal(fresh.list()[0].maintenance, undefined);
  assert.equal(fresh.pruneOffline(0, () => false).length, 1);
});

test('native streams are ignored after drain starts and after database close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-drain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new EventStore(dir);
  const append = () =>
    store.stream({ id: 'a', agent: 'test', cwd: dir }, 'request', { type: 'interrupted' });
  store.stopStreams();
  const before = store.bounds();
  append();
  assert.deepEqual(store.bounds(), before);
  store.close();
  append();
});

test(
  'device maintenance and Hub reconnect banner in light and dark at 390px',
  { timeout: 35000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-maintenance-ui-'));
    const hub = await createPierHub({ stateDir: dir, webRoot: resolve('apps/web/dist') });
    const origin = await hub.listen();
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
      await hub.close();
      await rm(dir, { recursive: true, force: true });
    });
    const id = randomUUID();
    await hub.storage.devices.enroll(id, 'test node', randomUUID());
    const pages = [];
    for (const theme of ['light', 'dark'] as const) {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      pages.push(page);
      page.setDefaultTimeout(7000);
      await page.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
      saveUpgrade(dir, { ...state(), phase: theme === 'light' ? 'installing' : 'rolled_back' });
      await hub.storage.devices.setMaintenance(id, localNotice(dir));
      const stream = page.waitForResponse(
        (res) => res.url().includes('/api/events') && res.status() === 200,
      );
      await page.goto(origin + '/#token=' + encodeURIComponent(hub.masterToken));
      await stream;
      await page.locator('.app-frame').waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      // 390px uses the mobile tab bar: Devices lives under More → Workspace.
      await page.getByTestId('mobile-tab-more').click();
      await page.getByTestId('mobile-more-page').waitFor();
      await page
        .locator('.mobile-more-row')
        .filter({ hasText: /设备|Devices/ })
        .first()
        .click();
      const label = page.locator('.paired-device-name');
      await label.waitFor();
      if (process.env.PIER_SAVE_SCREENSHOTS_DIR)
        await page.screenshot({
          path: join(process.env.PIER_SAVE_SCREENSHOTS_DIR, 'maintenance-' + theme + '.png'),
        });
      assert.match(
        await label.innerText(),
        theme === 'light' ? /升级中（v1.0.0 → v2.0.0）/ : /已自动回退唤醒/,
      );
      assert.ok(
        await label.evaluate(
          (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 390,
        ),
      );
      await page
        .locator('.devices-panel header button, .devices-panel button[aria-label="关闭"]')
        .first()
        .click();
      // Closing the overlay returns to More, which hides app-main; return to
      // the console layer so the global reconnect banner stays on screen.
      await page.getByTestId('mobile-tab-console').click();
      await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
    }
    saveUpgrade(dir, { ...state(), phase: 'restarting' });
    const response = await fetch(origin + '/api/devices/maintenance', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + hub.masterToken },
    });
    assert.equal(response.status, 200);
    for (const page of pages) await page.locator('.maintenance-note').waitFor();
    await hub.close();
    for (const page of pages) {
      await page.getByText('正在升级重启，自动重连中…').waitFor();
      assert.ok(
        await page
          .locator('.maintenance-note')
          .evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 390,
          ),
      );
    }
  },
);

test(
  'restart maintenance banner and failed state show restart copy (never upgrade failed) in light and dark at 390px',
  { timeout: 35000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-restart-maint-ui-'));
    const hub = await createPierHub({ stateDir: dir, webRoot: resolve('apps/web/dist') });
    const origin = await hub.listen();
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
      await hub.close();
      await rm(dir, { recursive: true, force: true });
    });

    const restartBase: UpgradeState = {
      ...state(),
      kind: 'restart',
      fromVersion: '0.16.23',
      targetVersion: '0.16.23',
    };
    const pages = [];
    for (const theme of ['light', 'dark'] as const) {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      pages.push(page);
      page.setDefaultTimeout(7000);
      await page.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
      saveUpgrade(dir, { ...restartBase, phase: 'failed' });
      const stream = page.waitForResponse(
        (res) => res.url().includes('/api/events') && res.status() === 200,
      );
      await page.goto(origin + '/#token=' + encodeURIComponent(hub.masterToken));
      await stream;
      await page.locator('.app-frame').waitFor();
      await page.locator('.maintenance-note').waitFor();
      const failedText = (await page.locator('.maintenance-note').innerText()).trim();
      assert.match(failedText, /重启失败/);
      assert.doesNotMatch(failedText, /升级失败/);
      assert.ok(
        await page
          .locator('.maintenance-note')
          .evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 390,
          ),
      );
    }

    saveUpgrade(dir, { ...restartBase, phase: 'restarting' });
    const response = await fetch(origin + '/api/devices/maintenance', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + hub.masterToken },
    });
    assert.equal(response.status, 200);
    await hub.close();
    for (const page of pages) {
      await page.getByText('正在重启服务，自动重连中…').waitFor();
      const restartingText = (await page.locator('.maintenance-note').innerText()).trim();
      assert.doesNotMatch(restartingText, /正在升级重启/);
      assert.ok(
        await page
          .locator('.maintenance-note')
          .evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 390,
          ),
      );
    }
  },
);
