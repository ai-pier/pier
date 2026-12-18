import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { addPluginEntries, loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';

const officialIds = [
  'matters',
  'terminal',
  'preview',
  'usage',
  'files',
  'git',
  'screen',
  'cron',
  'notify',
  'sync',
] as const;

test(
  'plugin page supports direct navigation, all 10 official plugins, and restart lifecycle',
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
          ['会话', '插件'],
        );
        await plugins.click();
        const manager = page.getByRole('main', { name: '插件管理' });
        await manager.waitFor();
        assert.equal(new URL(page.url()).searchParams.get('view'), 'plugins');
        if (step === 'install') {
          for (const id of officialIds) {
            await manager.getByTestId('plugin-' + id).waitFor();
          }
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
          const markdownSwitch = settings.getByRole('switch', { name: /Markdown/ });
          await markdownSwitch.waitFor();
          assert.equal(await markdownSwitch.getAttribute('aria-checked'), 'true');
          const categories = settings.getByRole('navigation', { name: '设置分类' });
          assert.deepEqual(await categories.getByRole('button').allTextContents(), [
            '返回应用',
            '常规',
            '工作区',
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
          assert.equal(await markdownSwitch.count(), 0);
          await search.fill('Markdown');
          await markdownSwitch.waitFor();
          assert.equal(await delivery.count(), 0);
          await search.fill('排版');
          await markdownSwitch.waitFor();
          assert.equal(await delivery.count(), 0);
          await search.clear();
          await appearance.waitFor();
          await markdownSwitch.click();
          assert.equal(await markdownSwitch.getAttribute('aria-checked'), 'false');
          await page.reload();
          await settings.waitFor();
          assert.equal(await markdownSwitch.getAttribute('aria-checked'), 'false');
          await markdownSwitch.click();
          assert.equal(await markdownSwitch.getAttribute('aria-checked'), 'true');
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

test(
  'plugin manager shows pure CLI plugins as enabled without restart and surfaces isolated plugin faults',
  { timeout: 30_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-plugin-web-diag-'));
    t.after(() => rm(state, { recursive: true, force: true }));

    const cliOnlyFile = join(state, 'pure-cli.mjs');
    await writeFile(
      cliOnlyFile,
      `export default {
        protocolVersion: 1,
        id: 'pure-cli-demo',
        name: 'Pure CLI Helper',
        version: '0.9.0',
        description: 'Pure CLI & Skill plugin.',
        cli({ program }) {
          program.command('pure-cli').description('Pure CLI command');
        },
      };`,
    );
    const brokenFile = join(state, 'broken-server.mjs');
    await writeFile(
      brokenFile,
      `export default {
        protocolVersion: 1,
        id: 'broken-demo',
        name: 'Broken Demo Plugin',
        server() {
          throw new Error('startup exploded');
        },
      };`,
    );

    await addPluginEntries(state, [brokenFile], { env: {} });
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service: new PierService([], () => true),
      webRoot: resolve('apps/web/dist'),
      ...(await loadPluginHost(state, {})),
    });
    t.after(() => server.close());

    // Install pure-CLI plugin AFTER daemon start (no restart!) to confirm immediate CLI/Skill status.
    const added = await addPluginEntries(state, [cliOnlyFile], { env: {} });
    assert.equal(added.restartRequired, false);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'zh-CN' });
    page.setDefaultTimeout(6000);
    t.after(() => page.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    await page.goto(base + '/?view=plugins#token=' + encodeURIComponent(journal.token));
    const manager = page.getByRole('main', { name: '插件管理' });
    await manager.waitFor();

    // No false restart banner for pure CLI plugin.
    assert.equal(await manager.getByText('pier connect --restart', { exact: true }).count(), 0);

    // Pure CLI plugin displays "已启用 · CLI / Skill" cleanly without "重启后启用".
    const cliRow = manager.getByTestId('plugin-pure-cli-demo');
    await cliRow.waitFor();
    await cliRow.getByText('已启用 · CLI / Skill', { exact: true }).waitFor();
    assert.equal(await cliRow.getByText('重启后启用').count(), 0);

    // Fault-isolated plugin displays warning badge and remediation alert.
    const brokenRow = manager.getByTestId('plugin-broken-demo');
    await brokenRow.waitFor();
    await brokenRow.getByText('启动隔离 · 存在故障', { exact: true }).waitFor();
    const alert = brokenRow.getByRole('alert');
    await alert.waitFor();
    assert.match((await alert.textContent()) ?? '', /startup exploded/);
    assert.match((await alert.textContent()) ?? '', /pier plugin remove broken-demo/);

    // Verify both dark mode and narrow mobile viewport (390x640) have zero horizontal overflow.
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    await page.setViewportSize({ width: 390, height: 640 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  },
);

test(
  'plugin manager confirms conflicting plugin switch and sends replaceConflicts: true atomically',
  { timeout: 35_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-plugin-web-conflict-'));
    t.after(() => rm(state, { recursive: true, force: true }));

    // Pre-install legacy matters plugin first.
    await addPluginEntries(state, [resolve('plugins/matters')], { env: {} });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    // Step 1: With matters installed and active, switch to matters-next via confirmation UI.
    {
      const journal = new SendJournal(state);
      const server = buildServer({
        journal,
        service: new PierService([], () => true),
        webRoot: resolve('apps/web/dist'),
        ...(await loadPluginHost(state, {})),
      });
      const page = await browser.newPage({ locale: 'zh-CN' });
      page.setDefaultTimeout(8000);
      try {
        const base = await server.listen({ host: '127.0.0.1', port: 0 });
        await page.goto(base + '/?view=plugins#token=' + encodeURIComponent(journal.token));
        const manager = page.getByRole('main', { name: '插件管理' });
        await manager.waitFor();

        const mattersRow = manager.getByTestId('plugin-matters');
        const nextRow = manager.getByTestId('plugin-matters-next');
        await mattersRow.waitFor();
        await nextRow.waitFor();
        await nextRow.getByText('与 Matters 互斥', { exact: true }).waitFor();

        // Click install on matters-next -> shows explicit conflict confirmation.
        await nextRow.getByRole('button', { name: '安装', exact: true }).click();
        const confirmBox = nextRow.getByTestId('plugin-conflict-confirm');
        await confirmBox.waitFor();
        const confirmText = (await confirmBox.textContent()) ?? '';
        assert.match(confirmText, /Matters/);
        assert.match(confirmText, /原有数据完整保留/);

        // Cancel works cleanly without touching manifest.
        await confirmBox.getByRole('button', { name: '取消', exact: true }).click();
        await nextRow.getByRole('button', { name: '安装', exact: true }).waitFor();
        assert.equal(await manager.getByText('pier connect --restart', { exact: true }).count(), 0);

        // Re-open and confirm atomic switch with { replaceConflicts: true }.
        await nextRow.getByRole('button', { name: '安装', exact: true }).click();
        const installRequest = page.waitForRequest(
          (req) =>
            req.method() === 'POST' &&
            req.url().endsWith('/api/plugin-management/matters-next/install'),
        );
        await nextRow
          .getByTestId('plugin-conflict-confirm')
          .getByRole('button', { name: '确认切换并安装', exact: true })
          .click();
        const req = await installRequest;
        assert.deepEqual(req.postDataJSON(), { replaceConflicts: true });

        await manager.getByText('pier connect --restart', { exact: true }).waitFor();
        await nextRow.getByText('重启后启用', { exact: true }).waitFor();
        await mattersRow.getByText('重启后停用', { exact: true }).waitFor();
        await mattersRow.getByText('已停用', { exact: true }).waitFor();
      } finally {
        await page.close();
        await server.close();
      }
    }

    // Step 2: After restart, matters-next is active alone without matters.
    {
      const journal = new SendJournal(state);
      const server = buildServer({
        journal,
        service: new PierService([], () => true),
        webRoot: resolve('apps/web/dist'),
        ...(await loadPluginHost(state, {})),
      });
      try {
        const res = await server.inject({
          url: '/api/plugins',
          headers: { authorization: 'Bearer ' + journal.token },
        });
        assert.deepEqual(
          res.json().map((p: { id: string }) => p.id),
          ['matters-next'],
        );
      } finally {
        await server.close();
      }
    }

    // Step 3: When a conflicting plugin is loaded externally via PIER_PLUGINS, UI blocks auto-switch.
    {
      const envState = await mkdtemp(join(tmpdir(), 'pier-plugin-web-unmanaged-'));
      t.after(() => rm(envState, { recursive: true, force: true }));
      const journal = new SendJournal(envState);
      const server = buildServer({
        journal,
        service: new PierService([], () => true),
        webRoot: resolve('apps/web/dist'),
        ...(await loadPluginHost(envState, { PIER_PLUGINS: resolve('plugins/matters') })),
      });
      const page = await browser.newPage({ locale: 'zh-CN' });
      page.setDefaultTimeout(8000);
      try {
        const base = await server.listen({ host: '127.0.0.1', port: 0 });
        await page.goto(base + '/?view=plugins#token=' + encodeURIComponent(journal.token));
        const manager = page.getByRole('main', { name: '插件管理' });
        await manager.waitFor();
        const nextRow = manager.getByTestId('plugin-matters-next');
        await nextRow.getByText('与 Matters 互斥', { exact: true }).waitFor();
        await nextRow.getByRole('button', { name: '安装', exact: true }).click();
        const confirmBox = nextRow.getByTestId('plugin-conflict-confirm');
        await confirmBox.waitFor();
        assert.match((await confirmBox.textContent()) ?? '', /由外部配置管理/);
        assert.equal(
          await confirmBox.getByRole('button', { name: '确认切换并安装', exact: true }).count(),
          0,
        );
      } finally {
        await page.close();
        await server.close();
      }
    }
  },
);
