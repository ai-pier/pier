import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import { composeCardReply } from '../packages/react/src/flow/card-reply.ts';
import { cardReply } from '../packages/react/src/flow/rich-content/action.ts';
import { pickPierSelectOption } from './helpers/pier-select.ts';

test('Card field replies match the native action envelope, HTML bridge replies retain their origin', () => {
  const req = {
    viewId: 'row/0',
    actionId: 'submit',
    page: 'p',
    text: '安排',
    values: { task: '<task>', level: 'high' },
  };
  const r = composeCardReply(req, { level: '优先级', task: '任务名' });
  assert.equal(
    r.protocolText,
    '安排\n优先级：high\n任务名：<task>\n<persona-action view="row/0" action="submit">{"values":{"level":"high","task":"\\u003ctask\\u003e"}}</persona-action>',
  );
  const roundTrip = cardReply(r.protocolText);
  assert.deepEqual(roundTrip?.values, r.values);
  assert.equal(roundTrip?.view, 'row/0');
  assert.ok(
    composeCardReply({ ...req, values: {} }, {}, true).protocolText.includes(
      '{"html":true,"values":{}}',
    ),
  );
});

test(
  'public host runs keyed HTML with native confirmation and submits declared form choices',
  { timeout: 35_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-card-host-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const web = join(dir, 'web');
    await mkdir(web);
    await cp(
      new URL('../apps/web/dist/assets/pier-html/', import.meta.url),
      join(web, 'assets', 'pier-html'),
      { recursive: true },
    );
    await writeFile(
      join(web, 'index.html'),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/app.js"></script>',
    );
    await build({
      entryPoints: [
        fileURLToPath(new URL('../packages/react/test/fixtures/card-host.tsx', import.meta.url)),
      ],
      outfile: join(web, 'app.js'),
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      minify: true,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const unused = async () => {
      throw Error('No native writes or reads expected');
    };
    const service = new PierService(
      [
        {
          source: 'fixture',
          adapter: {
            agent: 'claude',
            list: async () => [],
            lookup: unused,
            read: unused,
            send: unused,
          },
        },
      ],
      () => true,
    );
    const server = buildServer({
      journal: new SendJournal(join(dir, 'state')),
      service,
      webRoot: web,
    });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    await page.goto(origin);
    const bars = page.getByRole('complementary', { name: '状态栏示例' });
    await bars.getByRole('status').filter({ hasText: '等待输入' }).waitFor();
    assert.equal(await bars.locator('[data-running-bar]').count(), 2);
    await bars.getByRole('button', { name: '宿主控件' }).waitFor();
    const clock = bars.locator('.flow-running-clock');
    await clock.waitFor();
    assert.match((await clock.textContent())!, /^1m /);
    const form = page.getByTestId('interactive-card').first();
    const call = page.getByTestId('calls');
    await form.getByLabel('任务名').fill('演示');
    await pickPierSelectOption(page, form.getByLabel('优先级'), 'high');
    assert.equal(await form.getByRole('button', { name: '打开知识库' }).isEnabled(), false);
    await form.getByRole('button', { name: '提交任务' }).click();
    await form.getByRole('button', { name: '取消' }).click();
    assert.equal(await call.textContent(), '');
    await form.getByRole('button', { name: '提交任务' }).click();
    await form.getByRole('button', { name: '确认' }).click();
    await form.getByText('已提交', { exact: true }).waitFor();
    assert.match((await call.textContent())!, /任务名：演示[\s\S]*view="native-message\/0"/);
    assert.equal(
      await page.getByLabel('历史回放').getByRole('button', { name: '提交任务' }).isEnabled(),
      false,
    );
    assert.equal(await page.getByLabel('历史回放').getByLabel('任务名').inputValue(), '历史值');
    await page.getByLabel('历史回放').getByText('已提交', { exact: true }).waitFor();
    const preview = page.getByTestId('html-preview');
    await preview.getByRole('button', { name: '运行预览' }).click();
    const frame = preview.frameLocator('iframe');
    await frame.getByRole('button', { name: '选择' }).click();
    await frame.getByText('已选择', { exact: true }).waitFor();
    assert.equal(await preview.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await frame.locator('body').evaluate(() => window.origin), 'null');
    const confirm = preview.getByRole('group', { name: '确认卡片操作' });
    await confirm.getByRole('button', { name: '确认' }).click();
    await page.waitForFunction(() =>
      document.querySelector('output')?.textContent?.includes('view="native-message/1"'),
    );
    assert.match((await call.textContent())!, /action="widget">\{"html":true,"values":\{\}\}/);
    await preview.getByRole('button', { name: '停止预览' }).click();
    await preview.locator('iframe').waitFor({ state: 'detached' });
    const viz = page.getByRole('region', { name: '原生资源' });
    const rendered = viz.frameLocator('iframe').getByText('可视化已绘制', { exact: true });
    assert.equal(await viz.locator('iframe').count(), 0);
    await viz.scrollIntoViewIfNeeded();
    await rendered.waitFor();
    assert.equal(await viz.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    await page.evaluate(() => window.scrollTo(0, 0));
    await viz.locator('iframe').waitFor({ state: 'detached' });
    await viz.scrollIntoViewIfNeeded();
    await rendered.waitFor();
    assert.equal(await page.locator('html').getAttribute('data-loads'), '1');
  },
);
