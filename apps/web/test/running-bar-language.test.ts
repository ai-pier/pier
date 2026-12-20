import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page, type Request } from 'playwright';

const html = `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/bar.css">
<style>
  main { margin: auto; padding: 12px; max-width: 900px; }
  section { background: var(--bg-canvas); padding: 8px; }
</style>
<main>
  <b>React</b><section id="react"></section>
  <b>Vue</b><section id="vue"></section>
  <b>Web</b><section id="web"></section>
</main>
<script type="module" src="/bar.js"></script>`;

async function serveFixture() {
  const bundle = await build({
    entryPoints: { bar: fileURLToPath(new URL('./running-bar.fixture.tsx', import.meta.url)) },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outdir: 'out',
    loader: { '.woff2': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const assets = new Map(
    bundle.outputFiles.map((file) => ['/' + basename(file.path), file.contents]),
  );
  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    if (path === '/')
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    const asset = path && assets.get(path);
    if (!asset) return res.writeHead(404).end();
    res
      .writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' })
      .end(asset);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, url: 'http://127.0.0.1:' + address.port };
}

async function checkBars(page: Page, en: boolean, webEn = en) {
  for (const host of ['react', 'vue', 'web']) {
    const english = host === 'web' ? webEn : en;
    const work = english ? 'Working…' : '正在工作…';
    const reply = english ? 'Waiting for agent reply…' : '等待 Agent 回复…';
    const rows = [
      ['running', work, '17s'],
      ['running', english ? 'Turn elapsed' : '本轮用时', '1m 15s'],
      ['running', '检查 API · inspect', '5s'],
      ['awaiting-reply', reply, '9s'],
      ['waiting-approval', english ? 'Waiting for approval' : '等待审批', '1m 15s'],
      [
        'waiting-input',
        english ? 'Waiting for input' : '等待输入',
        english ? '1h 3m' : '1 小时 3 分',
      ],
      ['running', work, english ? '1d 1h 2m' : '1 天 1 小时 2 分'],
      ['running', work, '17s'],
    ];
    if (host !== 'web') rows.push(['awaiting-reply', reply, '3s']);
    const section = page.locator('#' + host);
    const actual = await section.locator('[data-running-bar]').evaluateAll((bars) =>
      bars.map((bar) => {
        const label = bar.querySelector('[role=status]');
        return [
          bar.getAttribute('data-activity'),
          label?.textContent,
          label?.getAttribute('title'),
          bar.querySelector('.flow-running-clock')?.textContent,
        ];
      }),
    );
    assert.deepEqual(
      actual,
      rows.map(([state, label, clock]) => [state, label, label, clock]),
      host,
    );
    assert.equal(
      await section.locator('.flow-waiting-label').textContent(),
      english ? 'Waiting for background task' : '等待后台任务',
    );
  }
}

async function checkLongDurations(page: Page, barEnglish: boolean, documentEnglish: boolean) {
  const hour = (english: boolean) => (english ? '1h 3m' : '1 小时 3 分');
  const day = (english: boolean) => (english ? '1d 1h 2m' : '1 天 1 小时 2 分');
  const waiting = {
    summary: day(barEnglish),
    names: ['build', '计时 · Timer'],
    clocks: [hour(barEnglish), day(barEnglish)],
  };
  const section = documentEnglish ? 'Section time ' : '本段用时 ';
  const work = {
    labels: [
      (documentEnglish ? 'Worked ' : '已工作 ') + hour(documentEnglish),
      documentEnglish ? 'Working…' : '正在工作…',
      section + hour(documentEnglish),
      section + day(documentEnglish),
    ],
    live: day(documentEnglish),
  };
  const actual = await page.locator('main > section').evaluateAll((hosts) =>
    hosts.map((host) => {
      const texts = (selector: string) =>
        Array.from(host.querySelectorAll(selector), (node) => node.textContent);
      return {
        host: host.id,
        summary: host.querySelector('.flow-waiting-toggle .flow-waiting-clock')?.textContent,
        names: texts('.flow-waiting-detail-name'),
        clocks: texts('.flow-waiting-detail .flow-waiting-clock'),
        labels: texts('.flow-work-toggle > span:not([aria-hidden]):not(.flow-work-clock)'),
        live: host.querySelector('.flow-work-clock')?.textContent,
      };
    }),
  );
  assert.deepEqual(actual, [
    { host: 'react', ...waiting, ...work },
    { host: 'vue', ...waiting, ...work },
    { host: 'web', ...waiting, labels: [], live: undefined },
  ]);
}

const evidence = fileURLToPath(
  new URL('../../../coverage/runningbar/screenshots/', import.meta.url),
);

test(
  'RunningBar uses explicit or document locale in React, Vue and Web',
  { timeout: 90000 },
  async (t) => {
    const { server, url } = await serveFixture();
    t.after(() => server[Symbol.asyncDispose]());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const now = Date.parse('2026-01-02T12:00:00Z');
    await page.clock.setFixedTime(now);

    async function open(query: string) {
      await page.goto(url + '/?' + query);
      await page.locator('#web .run-interrupt').waitFor();
      await page.locator('#react [data-running-bar]').first().waitFor();
      await page.locator('#vue [data-running-bar]').first().waitFor();
      await page.evaluate(() => document.fonts.ready);
    }

    for (const locale of ['en', 'zh']) {
      const en = locale === 'en';
      const doc = en ? 'zh-CN' : 'en-US';
      await open(`locale=${locale}&doc=${doc}`);
      assert.equal(await page.locator('html').getAttribute('lang'), doc);
      for (const host of ['react', 'vue', 'web']) {
        const toggle = page.locator('#' + host + ' .flow-waiting-toggle');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      }
      await page.locator('#vue .flow-exchange .flow-work-toggle').nth(1).waitFor();
      for (const width of [390, 360, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme });
          await page.evaluate((scheme) => {
            document.documentElement.dataset.theme = scheme;
          }, theme);
          const name = `${locale}-${width}-${theme}`;
          await page.screenshot({ path: evidence + name + '.png', fullPage: true });
          await checkBars(page, en);
          assert.equal(
            await page
              .getByRole('button', { name: en ? 'Interrupt Esc' : '中断 Esc', exact: true })
              .count(),
            1,
          );
          const clipped = await page
            .locator(
              '[data-running-bar], .flow-running-controls, .run-interrupt, .flow-running-clock, ' +
                '.flow-waiting-toggle, .flow-waiting-label, .flow-waiting-detail li, ' +
                '.flow-waiting-detail-name, .flow-waiting-clock, .flow-work-toggle, .flow-work-clock',
            )
            .evaluateAll((items) =>
              items
                .filter((item) => {
                  const box = item.getBoundingClientRect();
                  if (item.matches('.flow-waiting-clock, .flow-work-clock')) {
                    const before = item.previousElementSibling?.getBoundingClientRect();
                    const after = item.nextElementSibling?.getBoundingClientRect();
                    if ((before && before.right > box.left) || (after && after.left < box.right))
                      return true;
                  }
                  return (
                    box.width === 0 ||
                    box.height === 0 ||
                    box.left < 0 ||
                    box.right > innerWidth ||
                    item.scrollWidth > item.clientWidth ||
                    item.scrollHeight > item.clientHeight
                  );
                })
                .map((item) => item.textContent),
            );
          assert.deepEqual(clipped, [], name);
        }
      }
      await t.test(locale + ' long waiting clocks and ' + doc + ' work durations', async () => {
        await checkLongDurations(page, en, doc === 'en-US');
      });
    }

    await open('doc=en-GB');
    await checkBars(page, true, false);
    await open('doc=');
    await checkBars(page, false);
    await page.clock.setFixedTime(now + 1000);
    for (const host of ['react', 'vue', 'web']) {
      await page
        .locator('#' + host + ' .flow-running-clock')
        .filter({ hasText: /^18s$/ })
        .first()
        .waitFor();
    }

    for (const locale of ['en', 'zh']) {
      for (const trigger of ['click', 'Escape']) {
        await t.test(locale + ' interrupt via ' + trigger, async (t) => {
          const en = locale === 'en';
          const question = trigger === 'click';
          const query = 'locale=' + locale + '&doc=' + (en ? 'zh' : 'en');
          const button = page.locator('.run-interrupt');
          const label = en ? 'Interrupt' : '中断';
          const calls: Request[] = [];
          const path = '**/api/sessions/sample/interrupt';
          let acknowledge!: () => void;
          const receipt = new Promise<void>((resolve) => {
            acknowledge = resolve;
          });
          await page.route(path, async (route) => {
            calls.push(route.request());
            await receipt;
            await route.fulfill({ json: { nativeId: 'sample', turnId: 'turn' } });
          });
          t.after(() => page.unroute(path));
          await page.setViewportSize({ width: 360, height: 800 });
          await open(query + '&stale');
          assert.equal(await button.isDisabled(), true);
          await page.keyboard.press('Escape');
          await open(query + (question ? '&question' : ''));
          await page.evaluate(
            (theme) => {
              document.documentElement.dataset.theme = theme;
            },
            question ? 'dark' : 'light',
          );
          assert.equal(await button.isEnabled(), true);
          assert.equal(await button.locator('kbd').count(), question ? 0 : 1);
          if (question) {
            await page.keyboard.press('Escape');
            assert.equal(await button.isEnabled(), true);
            assert.equal(await button.innerText(), label);
          }
          assert.equal(calls.length, 0);
          if (question) await button.click();
          else await page.keyboard.press('Escape');
          await page
            .getByRole('button', { name: en ? 'Interrupting…' : '正在中断…', exact: true })
            .waitFor();
          assert.equal(await button.isDisabled(), true);
          await page.keyboard.press('Escape');
          const prefix = evidence + locale + '-' + trigger;
          await page.locator('#web').screenshot({ path: prefix + '-pending.png' });
          acknowledge();
          await page
            .getByRole('button', { name: en ? 'Interrupt requested' : '已请求中断', exact: true })
            .waitFor();
          assert.equal(await button.isDisabled(), true);
          await page.keyboard.press('Escape');
          await page.locator('#web').screenshot({ path: prefix + '-success.png' });
          assert.equal(calls.length, 1);
          assert.equal(calls[0].method(), 'POST');
          const body: unknown = calls[0].postDataJSON();
          assert.ok(
            body &&
              typeof body === 'object' &&
              'requestId' in body &&
              typeof body.requestId === 'string',
          );
          assert.match(
            body.requestId,
            /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
          );
          assert.deepEqual(body, { turnId: 'turn', requestId: body.requestId });
        });
      }
    }
    assert.deepEqual(errors, []);
  },
);
