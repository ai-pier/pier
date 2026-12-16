import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';

test(
  'plugin page supports direct navigation and manages a bundled plugin across daemon restarts',
  { timeout: 35_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-plugin-web-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const step of ['install', 'remove', 'done']) {
      const journal = new SendJournal(state);
      const server = buildServer({
        journal,
        service: new PierService([], () => true),
        webRoot: resolve('apps/web/dist'),
        ...(await loadPluginHost(state, {})),
      });
      const page = await browser.newPage({ locale: 'zh-CN' });
      page.setDefaultTimeout(6000);
      try {
        const base = await server.listen({ host: '127.0.0.1', port: 0 });
        const discovery = page.waitForResponse(
          (res) => res.url() === base + '/api/plugins' && res.ok(),
        );
        await page.goto(base + '/#token=' + encodeURIComponent(journal.token));
        const active = (await (await discovery).json()).map((p: { id: string }) => p.id);
        assert.deepEqual(active, step === 'remove' ? ['terminal'] : []);
        const plugins = page.getByRole('tab', { name: '插件管理' });
        assert.deepEqual(
          await page
            .getByRole('tablist', { name: '工作台视图' })
            .getByRole('tab')
            .allTextContents(),
          ['会话', '协作网', '插件'],
        );
        await plugins.click();
        const manager = page.getByRole('main', { name: '插件管理' });
        await manager.waitFor();
        assert.equal(new URL(page.url()).searchParams.get('view'), 'plugins');
        if (step === 'install') {
          const openSettings = page.getByRole('button', { name: '设置', exact: true });
          const settings = page.getByRole('main', { name: '设置' });
          await openSettings.click();
          await settings.getByRole('heading', { level: 1, name: '常规' }).waitFor();
          await settings.getByRole('heading', { level: 2, name: '编辑器' }).waitFor();
          assert.equal(await page.getByRole('dialog').count(), 0);
          assert.equal(await page.getByRole('tablist', { name: '工作台视图' }).count(), 0);
          assert.equal(new URL(page.url()).searchParams.get('view'), 'settings');
          const delivery = settings.getByRole('radiogroup', { name: '后续消息处理方式' });
          const modes = delivery.getByRole('radio');
          const queue = delivery.getByRole('radio', { name: /排队/ });
          const steer = delivery.getByRole('radio', { name: /引导/ });
          assert.equal(await modes.count(), 2);
          assert.equal(await modes.first().and(queue).count(), 1);
          assert.equal(await modes.last().and(steer).count(), 1);
          const categories = settings.getByRole('navigation', { name: '设置分类' });
          assert.deepEqual(await categories.getByRole('button').allTextContents(), [
            '返回应用',
            '常规',
            '外观',
            '插件',
          ]);
          const search = categories.getByRole('searchbox', { name: '搜索设置' });
          const appearance = categories.getByRole('button', { name: '外观', exact: true });
          await appearance.click();
          await settings.getByRole('heading', { level: 1, name: '外观' }).waitFor();
          await search.fill('排队');
          await appearance.waitFor({ state: 'hidden' });
          await categories.getByRole('button', { name: '常规', exact: true }).click();
          await delivery.waitFor();
          await search.clear();
          await appearance.waitFor();
          await page.reload();
          await settings.waitFor();
          await page.goBack();
          await manager.waitFor();
          await page.reload();
          await manager.waitFor();
          assert.equal(await plugins.getAttribute('aria-selected'), 'true');
          await openSettings.click();
          await categories.getByRole('button', { name: '返回应用' }).click();
          await manager.waitFor();
          assert.equal(new URL(page.url()).searchParams.get('view'), 'plugins');
        }
        const terminal = manager.getByTestId('plugin-terminal');
        const restart = manager.getByText('pier connect --restart', { exact: true });
        const verb = step === 'remove' ? '卸载' : '安装';
        const action = terminal.getByRole('button', { name: verb, exact: true });
        await action.waitFor();
        assert.equal(await restart.count(), 0);
        if (step === 'done') break;
        if (step === 'install') {
          const preview = manager.getByTestId('plugin-preview');
          await preview.getByRole('button', { name: '安装', exact: true }).click();
          await preview.getByRole('button', { name: '取消' }).click();
          await preview.getByRole('button', { name: '安装', exact: true }).waitFor();
          assert.equal(await restart.count(), 0);
        }
        await action.click();
        await terminal.getByRole('button', { name: '确认' + verb, exact: true }).click();
        await restart.waitFor();
        await terminal.getByText(step === 'install' ? '重启后启用' : '重启后卸载').waitFor();
        const live = await server.inject({
          url: '/api/plugins',
          headers: { authorization: 'Bearer ' + journal.token },
        });
        assert.deepEqual(
          live.json().map((p: { id: string }) => p.id),
          active,
        );
      } finally {
        await page.close();
        await server.close();
      }
    }
  },
);
