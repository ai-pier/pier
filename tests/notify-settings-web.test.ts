import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { defaultNotifyPreferences } from '../plugins/notify/src/model.ts';

test('Notify refreshes Feishu status without overwriting unsaved app and target fields', async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const bundle = new URL('../plugins/notify/dist/web/', import.meta.url);
  const entry = await readFile(new URL('entry.js', bundle));
  const design = await readFile(
    new URL('../apps/web/src/design-system.css', import.meta.url),
    'utf8',
  );
  const style = await readFile(new URL('style.css', bundle), 'utf8');
  let refreshes = 0;
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    switch (path) {
      case '/':
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html>
          <meta charset="UTF-8"><style>*{box-sizing:border-box}${design}${style}</style>
          <main></main><script type="module">
          import { register } from '/entry.js';
          register({
            registerSlot(name, mount) {
              const panel = mount(document.querySelector('main'), { isEn: false });
              return () => panel.dispose();
            },
            request: async (url, init) => (await fetch(url, init)).json()
          });
          </script>`,
        });
      case '/entry.js':
        return route.fulfill({ contentType: 'text/javascript', body: entry });
      case '/api/notify/preferences':
        return route.fulfill({
          json: {
            preferences: defaultNotifyPreferences(),
            status: {
              activeOnThisHost: true,
              workspaceRole: 'hub',
              recentDeliveries: { sent: 0, suppressed: 0 },
              webPush: { activeSubscriptions: 0 },
            },
          },
        });
      case '/api/notify/subscriptions':
        return route.fulfill({ json: { subscriptions: [] } });
      case '/api/workspace/devices':
        return route.fulfill({ json: { devices: [] } });
      case '/api/notify/presence':
        return route.fulfill({ json: { ok: true } });
      case '/api/notify/feishu/binding':
        assert.equal(route.request().method(), 'GET');
        return route.fulfill({
          json: {
            app: { appId: 'saved', configured: true, domain: 'feishu', connected: ++refreshes > 1 },
            binding: {
              bound: true,
              defaultTarget: { mode: 'session', deviceId: 'device', agent: 'codex', cwd: '/saved' },
            },
          },
        });
      default:
        return route.abort();
    }
  });
  await page.goto('https://notify.test/');
  await page.getByText('已配置（未连接）', { exact: true }).waitFor();
  const appId = page.getByPlaceholder('cli_xxxxxxxx');
  const cwd = page.getByPlaceholder('/path/to/repo');
  assert.equal(await cwd.inputValue(), '/saved');
  await appId.fill('draft');
  await cwd.fill('/draft');
  await page.getByRole('button', { name: '刷新连接与绑定状态' }).click();
  await page.getByText('长连接在线', { exact: true }).waitFor();
  assert.equal(refreshes, 2);
  assert.equal(await appId.inputValue(), 'draft');
  assert.equal(await cwd.inputValue(), '/draft');
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const colors = new Set<string>();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      colors.add(
        await page
          .locator('.notify-card')
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundColor),
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        width,
        theme + ' ' + width,
      );
    }
    assert.equal(colors.size, 2);
  }
  assert.deepEqual(errors, []);
});
