import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { splitNpmSpec, type NpmRunner } from '../apps/daemon/src/runtimes.ts';
import { PierService } from '../packages/core/src/service.ts';

function fixtureSource(identity: string, acp: boolean): string {
  const identify = acp
    ? `  identify(options) { return { id: 'acp-' + String((options && options.preset) || 'default'), label: 'ACP ' + String((options && options.preset) || 'default') }; },\n`
    : '';
  return `export default {
  protocolVersion: 1,
  id: '${identity}',
  label: '${identity} Fixture',
${identify}  create() {
    return {
      source: '${identity}',
      adapter: {
        agent: '${identity}',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`;
}

function offlineRunner(): NpmRunner {
  return async (args: string[]) => {
    const prefix = args[args.indexOf('--prefix') + 1];
    const spec = args[args.length - 1].replace(/@latest$/, '');
    const { name } = splitNpmSpec(spec);
    const pkgDir = join(prefix, 'node_modules', ...name.split('/'));
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version: '2.0.0', type: 'module', exports: './index.js' }) + '\n',
    );
    const acp = name === '@ai-pier/runtime-acp';
    const identity = acp
      ? 'acp'
      : name.replace('@ai-pier/runtime-', '').replace('@', '').replace('/', '-');
    await writeFile(join(pkgDir, 'index.js'), fixtureSource(identity, acp));
    return { stdout: '', stderr: '' };
  };
}

test(
  'runtime manager tabs, install/reinstall/remove lifecycle, custom form and responsive layout',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-runtime-web-'));
    t.after(() => rm(state, { recursive: true, force: true }));

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const journal = new SendJournal(state);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PIER_RUNTIME_CONFIG;
    const runtimeManagement = await createRuntimeManagement({
      state,
      env,
      npmRunner: offlineRunner(),
      active: () => [],
    });
    const server = buildServer({
      journal,
      service: new PierService([], () => true),
      webRoot: resolve('apps/web/dist'),
      ...(await loadPluginHost(state, {})),
      runtimeManagement,
    });
    t.after(() => server.close());

    const page = await browser.newPage({ locale: 'zh-CN' });
    page.setDefaultTimeout(8000);
    t.after(() => page.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    await page.goto(base + '/?view=plugins#token=' + encodeURIComponent(journal.token));
    const main = page.getByRole('main', { name: '插件管理' });
    await main.waitFor();

    const sectionTabs = page.getByRole('tablist', { name: '管理分类' });
    await sectionTabs.waitFor();
    assert.deepEqual(await sectionTabs.getByRole('tab').allTextContents(), ['插件', '运行时']);

    // Runtime tab lists the built-in catalog as available.
    await sectionTabs.getByRole('tab', { name: '运行时' }).click();
    const runtimeView = page.locator('.manager-tabs');
    await runtimeView.getByTestId('runtime-codex').waitFor();
    await runtimeView.getByTestId('runtime-gemini').waitFor();
    await runtimeView.getByTestId('runtime-opencode').waitFor();

    // Install codex through the UI; restart banner + pending badge + alert dot appear.
    const codexRow = runtimeView.getByTestId('runtime-codex');
    const installResponse = page.waitForResponse((res) =>
      res.url().endsWith('/api/runtime-management/install'),
    );
    await codexRow.getByRole('button', { name: '安装', exact: true }).click();
    assert.equal((await installResponse).status(), 200);
    await runtimeView.getByText('pier connect --restart', { exact: true }).waitFor();
    await codexRow.getByText('待重启生效', { exact: true }).waitFor();
    await codexRow.getByRole('button', { name: '重新安装' }).waitFor();
    await page.getByTestId('runtime-tab-alert').waitFor();

    // Reinstall posts to the dedicated endpoint and keeps the row usable.
    const reinstallResponse = page.waitForResponse((res) =>
      res.url().endsWith('/api/runtime-management/codex/reinstall'),
    );
    await codexRow.getByRole('button', { name: '重新安装' }).click();
    assert.equal((await reinstallResponse).status(), 200);
    await codexRow.getByRole('button', { name: '重新安装' }).waitFor();

    // Custom install form validates locally then submits package + registry.
    const customForm = runtimeView.locator('.runtime-custom-form');
    await runtimeView.getByRole('button', { name: /安装自定义 npm 运行时/ }).click();
    await customForm.waitFor();
    await customForm.getByPlaceholder(/@ai-pier\/runtime-example/).fill('bad spec!');
    await customForm.getByRole('button', { name: '安装', exact: true }).click();
    await customForm.getByRole('alert').waitFor();
    assert.match((await customForm.getByRole('alert').textContent()) ?? '', /npm 包名/);

    const customRequest = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/runtime-management/install'),
    );
    await customForm.getByPlaceholder(/@ai-pier\/runtime-example/).fill('@scope/e2e-demo');
    await customForm.locator('input').nth(1).fill('https://registry.example.com/');
    await customForm.getByRole('button', { name: '安装', exact: true }).click();
    const request = await customRequest;
    assert.deepEqual(request.postDataJSON(), {
      package: '@scope/e2e-demo',
      registry: 'https://registry.example.com/',
    });
    await runtimeView.getByTestId('runtime-scope-e2e-demo').waitFor();

    // Remove codex with inline confirmation; it returns to the available list.
    const removeResponse = page.waitForResponse((res) =>
      res.url().endsWith('/api/runtime-management/codex/remove'),
    );
    await codexRow.getByRole('button', { name: '移除', exact: true }).click();
    await codexRow.getByRole('button', { name: '确认移除', exact: true }).click();
    assert.equal((await removeResponse).status(), 200);
    await codexRow.getByRole('button', { name: '安装', exact: true }).waitFor();

    // Switching back to the plugin tab keeps the secondary tab switch usable.
    await sectionTabs.getByRole('tab', { name: '插件' }).click();
    await main.getByRole('heading', { name: '已安装' }).waitFor();

    // Responsive + theme checks: desktop light, 390px light, 390px dark, desktop dark.
    await sectionTabs.getByRole('tab', { name: '运行时' }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      '390px light mode must not overflow horizontally',
    );
    // The mobile theme switch lives in the More layer; return to the runtime tab afterwards.
    await page.getByTestId('mobile-tab-more').click();
    await page.getByTestId('mobile-more-page').waitFor();
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    await page.goBack();
    await page.locator('.app-frame[data-mobile-layer="view"]').waitFor();
    await sectionTabs.getByRole('tab', { name: '运行时' }).click();
    await page.waitForTimeout(150);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      '390px dark mode must not overflow horizontally',
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  },
);
