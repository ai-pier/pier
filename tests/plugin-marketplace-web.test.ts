import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { marketplace, registry } from './fixtures/plugin-marketplace.ts';

const desktop = { width: 1440, height: 900 };
const mobile = { width: 390, height: 844 };

async function checkLayout(page: Page, step: string) {
  for (const size of [desktop, mobile]) {
    await page.setViewportSize(size);
    const layout = await page.evaluate(() => {
      const elements = document.querySelectorAll<HTMLElement>(
        '.plugin-manager, .plugin-item, .plugin-confirm, .plugin-sources, .plugin-source-bar, .plugin-actions, .plugin-install-dialog, .plugin-sources form',
      );
      return {
        theme: document.documentElement.dataset.theme,
        width: innerWidth,
        height: innerHeight,
        documentWidth: document.documentElement.scrollWidth,
        overflow: Array.from(elements)
          .filter((el) => {
            const box = el.getBoundingClientRect();
            return (
              el.scrollWidth > el.clientWidth + 1 || box.left < -1 || box.right > innerWidth + 1
            );
          })
          .map((el) => el.className),
      };
    });
    assert.equal(layout.width, size.width);
    assert.equal(layout.height, size.height);
    assert.equal(layout.documentWidth, size.width);
    assert.deepEqual(layout.overflow, [], step + ' ' + layout.theme + ' ' + size.width);
  }
  await page.setViewportSize(desktop);
}

test(
  'Playwright discovers a contribution, confirms its package before install and toggles without data loss in both themes and sizes',
  { timeout: 45000 },
  async (t) => {
    const { state, env, start } = await marketplace(t);
    const { url, mock, plugin } = await registry(t, state, env);
    mock.plugins = [];
    const { server, token } = await start();
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'zh-CN', viewport: desktop });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base + '/?view=plugins#token=' + encodeURIComponent(token));
    const panel = page.locator('.plugin-sources');
    const row = page.getByTestId('plugin-contributed');
    await panel.getByRole('button', { name: '添加插件源' }).click();
    await panel.getByLabel('目录地址').fill(url);
    await pickPierSelectOption(page, panel.getByLabel('来源类型'), 'internal');
    await panel.getByLabel('源名称').fill('Internal contributions');
    await checkLayout(page, 'form');
    await panel.getByRole('button', { name: '订阅' }).click();
    await panel.getByText('Internal contributions', { exact: true }).waitFor();
    await panel.getByText(/最近刷新/).waitFor();
    assert.equal(await row.count(), 0);
    mock.plugins.push(plugin);
    await panel.getByRole('button', { name: '刷新目录' }).click();
    await row.getByText('内网', { exact: true }).waitFor();
    await row.getByText(/Team Pier/).waitFor();
    await row.getByText('社区贡献的命令行插件').waitFor();
    assert.equal(await row.getByRole('link').getAttribute('href'), plugin.homepage);
    const install = row.getByRole('button', { name: '安装', exact: true });
    const dialog = page.getByRole('dialog', { name: /确认安装/ });
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: '切换到深色模式' }).click();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      await install.click();
      await dialog.waitFor();
      const text = await dialog.innerText();
      for (const detail of [
        plugin.package,
        plugin.registry!,
        url,
        'Internal contributions',
        '同一进程',
        '可信插件',
      ])
        assert.ok(text.includes(detail), detail);
      await checkLayout(page, 'confirm');
      assert.equal(mock.downloads, 0);
      if (theme === 'light') await dialog.getByRole('button', { name: '取消' }).click();
    }
    const post = page.waitForRequest((r) => r.url().endsWith('/contributed/install'));
    await dialog.getByRole('button', { name: '确认安装', exact: true }).click();
    const req = await post;
    assert.ok(req.postDataJSON().sourceId);
    assert.ok(req.headers()['if-match']);
    await row.getByText('已启用 · CLI / Skill').waitFor();
    assert.ok(mock.downloads >= 2);
    const toggle = row.getByRole('switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await toggle.click();
    await row.getByText('已停用', { exact: true }).waitFor();
    await row.getByText(/保留配置和数据/).waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await page.getByText('pier connect --restart').count(), 0);
    await row.getByRole('button', { name: '配置' }).waitFor();
    await checkLayout(page, 'disabled');
    await page.getByRole('button', { name: '切换到浅色模式' }).click();
    await page.locator('html[data-theme="light"]').waitFor();
    await checkLayout(page, 'disabled');
    await page.setViewportSize(mobile);
    await toggle.click();
    await row.getByText('已启用 · CLI / Skill').waitFor();
    mock.status = 503;
    await panel.getByRole('button', { name: '刷新目录' }).click();
    await panel.getByRole('alert').filter({ hasText: /503/ }).waitFor();
    await panel.getByRole('button', { name: '移除', exact: true }).click();
    await panel.getByRole('button', { name: '确认移除' }).click();
    await panel.getByText('Internal contributions').waitFor({ state: 'hidden' });
    await row.getByRole('button', { name: '卸载' }).click();
    await row.getByRole('button', { name: '确认卸载' }).click();
    await row.waitFor({ state: 'hidden' });
    await page.goto(base + '/?view=plugins&lang=en');
    await panel.getByRole('button', { name: 'Add source' }).click();
    await panel.getByLabel('Catalog URL').waitFor();
    await checkLayout(page, 'English form');
    assert.deepEqual(errors, []);
  },
);
