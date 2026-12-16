import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { context } from 'esbuild';
import { chromium } from 'playwright';

// Serve an independent Vue SFC consumer with the runtime assets published by its package.
async function serveHost(directory: string) {
  const host = fileURLToPath(new URL('../packages/vue/test/fixtures/Host.vue', import.meta.url));
  const require = createRequire(host);
  const { parse, compileScript } = require('vue/compiler-sfc');
  const runtime = require.resolve('@ai-pier/vue/build-html-runtime');
  await (await import(pathToFileURL(runtime).href)).buildHtmlRuntime(directory);
  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/host.css"><main id="app"></main><script type="module" src="/host.js"></script></html>',
  );
  const build = await context({
    stdin: {
      contents:
        "import {createApp} from 'vue'; import Host from './Host.vue'; createApp(Host).mount('#app');",
      resolveDir: dirname(host),
    },
    outfile: join(directory, 'host.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    plugins: [
      {
        name: 'vue-host-fixture',
        setup(builder) {
          builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
            const { descriptor, errors } = parse(await readFile(path, 'utf8'), { filename: path });
            assert.deepEqual(errors, []);
            const script = compileScript(descriptor, { id: 'host', inlineTemplate: true });
            return { contents: script.content, loader: 'ts', resolveDir: dirname(path) };
          });
        },
      },
    ],
  });
  try {
    const { port } = await build.serve({ host: '127.0.0.1', port: 0, servedir: directory });
    return { origin: 'http://127.0.0.1:' + port, close: () => build.dispose() };
  } catch (error) {
    await build.dispose();
    throw error;
  }
}

test(
  'a Vue SFC embeds the public preset and retains slot and disclosure state across streamed updates',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-vue-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const host = await serveHost(directory);
    t.after(() => host.close());
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(host.origin);

    await page.getByText('A 的问题', { exact: true }).waitFor();
    await page.getByRole('button', { name: /@设计评审/ }).click();
    assert.equal(await page.getByLabel('打开引用').textContent(), 'codex.ref.A:设计评审');
    await page
      .getByRole('article', { name: 'answer' })
      .locator('strong')
      .filter({ hasText: '首条回复' })
      .waitFor();
    const work = page.getByRole('region', { name: 'A question' });
    await work.getByRole('button', { name: '图表组 0' }).click();
    await work.getByRole('button', { name: '已工作 1m 1s' }).click();
    const tool = work.getByTestId('tool-step');
    await tool.locator('summary').click();
    await tool.getByRole('img', { name: '执行中' }).waitFor();
    await tool.locator('pre').filter({ hasText: '"rows": 1' }).waitFor();
    await page.getByRole('button', { name: '更新消息' }).click();
    await page.getByRole('article', { name: 'next' }).getByText('新消息').waitFor();
    await tool.locator('pre').filter({ hasText: '"rows": 2' }).waitFor();
    await tool.getByRole('img', { name: '已完成' }).waitFor();
    assert.equal(
      await work.getByRole('button', { name: '已工作 2m 5s' }).getAttribute('aria-expanded'),
      'true',
    );
    await work.getByRole('button', { name: '图表组 1' }).waitFor();

    const embeddedWork = page.getByRole('region', { name: '独立工作过程' });
    const workToggle = embeddedWork.getByRole('button', { name: '已工作 3s' });
    assert.equal(await workToggle.getAttribute('aria-expanded'), 'false');
    await workToggle.click();
    await embeddedWork.getByText('运行 2 条命令').waitFor();
    await embeddedWork.getByRole('button', { name: '图表组 0' }).click();
    await embeddedWork.getByRole('button', { name: '图表组 1' }).waitFor();
    await workToggle.click();
    await embeddedWork.getByText('运行 2 条命令').waitFor({ state: 'detached' });

    const bar = page.locator('[data-running-bar]');
    await bar.getByText('团队状态').waitFor();
    await bar.getByRole('button', { name: '等待用户' }).click();
    await bar.getByRole('status').filter({ hasText: '等待输入' }).waitFor();
    await page.getByRole('img', { name: '统计图' }).waitFor();
    await page.getByRole('button', { name: '查看 统计图' }).click();
    const dialog = page.getByRole('dialog', { name: '图片预览' });
    await dialog.getByRole('img', { name: '统计图' }).waitFor();
    assert.equal(await page.getByLabel('图片请求').textContent(), 'A/chart/thumb A/chart/full');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    const card = page.getByTestId('interactive-card');
    await card.getByRole('button', { name: '发送选择' }).click();
    await card.getByText('发送这次选择？').waitFor();
    await card.getByRole('button', { name: '取消' }).click();
    assert.equal(await page.getByLabel('原生回复').textContent(), '');
    await card.getByRole('button', { name: '发送选择' }).click();
    await card.getByRole('button', { name: '确认' }).click();
    const cardReply =
      '选择好了\n<persona-action view="answer/0" action="select">{"values":{}}</persona-action>';
    await page.getByLabel('原生回复').filter({ hasText: cardReply }).waitFor();

    const preview = page.getByTestId('html-preview');
    const [worker] = await Promise.all([
      page.waitForEvent('worker'),
      preview.getByRole('button', { name: '运行预览' }).click(),
    ]);
    await preview.frameLocator('iframe').getByRole('button', { name: '继续' }).click();
    const confirm = preview.getByRole('group', { name: '确认卡片操作' });
    await confirm.getByText('继续讨论').waitFor();
    assert.equal(await page.getByLabel('原生回复').textContent(), cardReply);
    await confirm.getByRole('button', { name: '确认' }).click();
    const protocol =
      '继续讨论\n<persona-action view="card-17" action="continue">{"html":true,"values":{}}</persona-action>';
    await page.getByLabel('原生回复').filter({ hasText: protocol }).waitFor();
    assert.equal(await page.getByLabel('原生回复').textContent(), cardReply + '\n' + protocol);

    await Promise.all([
      worker.waitForEvent('close'),
      page.getByRole('button', { name: '切换会话' }).click(),
    ]);
    await preview.waitFor({ state: 'detached' });
    await page.getByText('B 的问题', { exact: true }).waitFor();
    const nextWork = page.getByRole('region', { name: 'B question' });
    await nextWork.getByRole('button', { name: '图表组 0' }).waitFor();
    assert.equal(
      await nextWork.getByRole('button', { name: '已工作 2m 5s' }).getAttribute('aria-expanded'),
      'false',
    );
    assert.equal(await nextWork.getByTestId('tool-step').count(), 0);
    assert.deepEqual(errors, []);
  },
);
