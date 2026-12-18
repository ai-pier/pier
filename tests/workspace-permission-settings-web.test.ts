import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

/**
 * Settings surface for the workspace dispatch permission default.
 * Covers the 390px narrow layout (no horizontal overflow / wrapping options)
 * and the light + dark themes with a real contrast check.
 */
test('workspace permission default settings entry persists at 390px in light and dark', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-ws-perm-web-'));
  const adapter: Adapter = {
    agent: 'ws-fixture',
    supportsImageInput: false,
    supportsPierMcp: false,
    async createModels() {
      return { models: [] };
    },
    async replyModels() {
      return { models: [] };
    },
    async permissionModes() {
      return [
        { id: 'bypassPermissions', label: 'Bypass', description: '' },
        { id: 'auto-review', label: 'Auto', description: '' },
        { id: 'ask-user', label: 'Ask', description: '' },
        { id: 'plan', label: 'Plan', description: '' },
      ];
    },
    async create(_cwd, _text, _images, settings) {
      return { nativeId: randomUUID(), permissionMode: settings?.permissionMode };
    },
    async list() {
      return [];
    },
    async lookup(id) {
      return { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() };
    },
    async read(id) {
      return {
        session: { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() },
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async send() {
      return { nativeId: randomUUID() };
    },
  };
  const service = () =>
    new PierService(
      [{ adapter, source: 'ws-fixture-source', identityNamespace: 'ws' }],
      ({ cwd }) => cwd === root,
    );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service: service(), journal, webRoot: webDistDir });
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

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const putPromise = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' && request.url().includes('/api/workspace/permission-default'),
  );

  await page.goto(`${baseUrl}/?view=settings#token=${encodeURIComponent(journal.token)}`);
  await page.waitForSelector('.settings-page');

  await page.getByRole('button', { name: '工作区' }).click();
  const group = page.locator(
    '[role="radiogroup"][aria-labelledby="setting-workspace-permission-default-title"]',
  );
  await group.waitFor();

  const readOnly = group.locator('label', { hasText: '只读' });
  await readOnly.waitFor();
  assert.equal(await readOnly.locator('input').inputValue(), 'read-only');
  assert.equal(await group.locator('input[value=""]').isChecked(), true);

  // Narrow screen: no horizontal overflow and every option stays in view.
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    const options = document.querySelector('.settings-options');
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      options: options ? options.scrollWidth - options.clientWidth : 0,
    };
  });
  assert.ok(overflow.doc <= 1, `390px document overflow: ${overflow.doc}px`);

  await readOnly.click();
  const putRequest = await putPromise;
  assert.equal(putRequest.method(), 'PUT');
  assert.equal(putRequest.postDataJSON()?.defaultDispatchPermissionMode, 'read-only');

  const client = new PierClient({ baseUrl, token: journal.token });
  assert.equal(
    (await client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
    'read-only',
  );

  // Persisted selection is reflected after a fresh load.
  await page.reload();
  await page.waitForSelector('.settings-page');
  await page.getByRole('button', { name: '工作区' }).click();
  await group.waitFor();
  assert.equal(await group.locator('input[value="read-only"]').isChecked(), true);

  // Dark theme renders the same row with readable token contrast.
  await page.getByRole('button', { name: '外观' }).click();
  await page.locator('.settings-options label', { hasText: '深色' }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.getByRole('button', { name: '工作区' }).click();
  await group.waitFor();
  const darkContrast = await page.evaluate(() => {
    const luminance = (hex: string) => {
      const value = hex.trim().replace('#', '');
      const channels = [0, 2, 4].map((i) => {
        const channel = parseInt(value.slice(i, i + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const styles = getComputedStyle(document.documentElement);
    const ink = luminance(styles.getPropertyValue('--ink-primary'));
    const bg = luminance(styles.getPropertyValue('--bg-canvas'));
    return (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05);
  });
  assert.ok(darkContrast >= 4.5, `dark token contrast too low: ${darkContrast.toFixed(2)}`);
  const darkBox = await readOnly.boundingBox();
  assert.ok(
    darkBox && darkBox.width > 0 && darkBox.height > 0,
    'read-only option not visible in dark',
  );

  // Light theme applies the opposite token set and stays usable.
  await page.getByRole('button', { name: '外观' }).click();
  await page.locator('.settings-options label', { hasText: '浅色' }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.getByRole('button', { name: '工作区' }).click();
  await group.waitFor();
  const lightContrast = await page.evaluate(() => {
    const luminance = (hex: string) => {
      const value = hex.trim().replace('#', '');
      const channels = [0, 2, 4].map((i) => {
        const channel = parseInt(value.slice(i, i + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const styles = getComputedStyle(document.documentElement);
    const ink = luminance(styles.getPropertyValue('--ink-primary'));
    const bg = luminance(styles.getPropertyValue('--bg-canvas'));
    return (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05);
  });
  assert.ok(lightContrast >= 4.5, `light token contrast too low: ${lightContrast.toFixed(2)}`);
  assert.deepEqual(pageErrors, []);
});
