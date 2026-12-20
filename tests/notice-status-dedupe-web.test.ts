import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium } from 'playwright';

// Synthetic, isolated regression for the notice title/status semantic
// duplication. Mirrors the frozen 0.15.8 payload and the corrected producer
// chain. Binds an ephemeral loopback server only; no real sessions.

type Status = 'failed' | 'interrupted' | 'completed';

interface CaseSpec {
  id: string;
  title: string;
  status?: Status;
  detail?: string;
  text: string;
  expectStrong: string;
  expectChip?: string;
  expectName?: string;
  stateToken?: string;
  dedupe?: boolean;
  legacy?: boolean;
}

const detail = '示例错误：进程以退出码 1 结束';
const quotaDetail = '额度已用尽，请稍后重试（rate limit: quota exceeded）';
const interruptDetail = '用户中断了本轮执行';

const cases: CaseSpec[] = [
  {
    id: 'failed-new',
    title: '本轮执行',
    status: 'failed',
    detail,
    text: '本轮执行',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectName: '本轮执行失败',
    stateToken: '失败',
    dedupe: true,
  },
  {
    id: 'quota-new',
    title: '本轮执行',
    status: 'failed',
    detail: quotaDetail,
    text: '本轮执行',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectName: '本轮执行失败',
    stateToken: '失败',
    dedupe: true,
  },
  {
    id: 'interrupted-new',
    title: '本轮执行',
    status: 'interrupted',
    detail: interruptDetail,
    text: '本轮执行',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectName: '本轮执行已中断',
    stateToken: '中断',
    dedupe: true,
  },
  {
    id: 'interrupted-plain',
    title: '本轮执行',
    status: 'interrupted',
    text: '本轮执行',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectName: '本轮执行已中断',
    stateToken: '中断',
    dedupe: true,
  },
  {
    id: 'legacy-failed-0158',
    title: '本轮执行失败',
    status: 'failed',
    detail,
    text: '本轮执行失败',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectName: '本轮执行失败',
    stateToken: '失败',
    dedupe: true,
    legacy: true,
  },
  {
    id: 'legacy-interrupted-0158',
    title: '本轮已中断',
    status: 'interrupted',
    detail: interruptDetail,
    text: '本轮已中断',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectName: '本轮执行已中断',
    stateToken: '中断',
    dedupe: true,
    legacy: true,
  },
  {
    id: 'custom-compact-no-status',
    title: 'Codex 已压缩上下文',
    text: 'Codex 已压缩上下文',
    expectStrong: 'Codex 已压缩上下文',
  },
  {
    id: 'custom-clean-status',
    title: '后台任务',
    status: 'completed',
    text: '后台任务',
    expectStrong: '后台任务',
    expectChip: '已完成',
    expectName: '后台任务已完成',
  },
  {
    id: 'custom-verbatim-state-word',
    title: '失败复盘记录',
    status: 'failed',
    text: '失败复盘记录',
    expectStrong: '失败复盘记录',
    expectChip: '失败',
    expectName: '失败复盘记录失败',
  },
];

function presentationFor(c: CaseSpec) {
  return {
    kind: 'notice' as const,
    title: c.title,
    ...(c.status ? { status: c.status } : {}),
    ...(c.detail !== undefined ? { detail: c.detail } : {}),
  };
}

const reactHarness = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Notice } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
import '@ai-pier/react/primitives.css';
const cases = ${JSON.stringify(
  cases.map((c) => ({ id: c.id, text: c.text, notice: presentationFor(c) })),
)};
const App = () => createElement('div', {
  'data-pier-ui': '',
  style: { padding: '12px', minHeight: '100vh', background: 'var(--pier-surface,#fff)', color: 'var(--pier-text,#000)' },
}, cases.map((c) => createElement('section', { key: c.id, 'data-case': c.id, style: { margin: '14px 0' } },
  createElement(Notice, { notice: c.notice, text: c.text })));
createRoot(document.getElementById('root')).render(createElement(App));
`;

const vueHarness = `
import { createApp, defineComponent, h } from 'vue';
import { MessageBlock } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
const messages = ${JSON.stringify(
  cases.map((c) => ({
    id: c.id,
    role: 'system',
    nativeType: c.status ? 'turn/' + c.status : 'notice',
    text: c.text,
    presentation: presentationFor(c),
  })),
)};
const App = defineComponent({
  setup() {
    return () => h('div', { 'data-pier-ui': '', style: { padding: '12px', minHeight: '100vh' } },
      messages.map((m) => h('section', { key: m.id, 'data-case': m.id },
        h(MessageBlock, { message: m }))));
  },
});
createApp(App).mount('#root');
`;

async function bundle(source: string, resolveDir: string, entryName: string) {
  return build({
    stdin: { contents: source, sourcefile: entryName + '.ts', resolveDir, loader: 'ts' },
    outdir: 'out',
    entryNames: entryName,
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    minify: true,
    write: false,
    bundle: true,
  });
}

test(
  'notice heading states render once in React and Vue at 360/390/1440 light and dark',
  { timeout: 240000 },
  async () => {
    const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));
    const vueDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
    // Build sequentially to keep the clean 4G container within memory limits.
    const reactBundle = await bundle(reactHarness, reactDir, 'notice-react');
    const vueBundle = await bundle(vueHarness, vueDir, 'notice-vue');
    const assets = new Map<string, Buffer>();
    for (const b of [reactBundle, vueBundle]) {
      for (const file of b.outputFiles ?? []) assets.set('/' + basename(file.path), file.contents);
    }
    const html = (entry: string, css: string) =>
      '<!doctype html><html><head><meta charset="utf-8">' +
      `<link rel="stylesheet" href="/${css}"></head>` +
      `<body style="margin:0"><div id="root"></div><script type="module" src="/${entry}"></script></body></html>`;
    const server = createServer((req, res) => {
      const url = req.url ?? '';
      if (url === '/react') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html('notice-react.js', 'notice-react.css'));
        return;
      }
      if (url === '/vue') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html('notice-vue.js', 'notice-vue.css'));
        return;
      }
      const file = assets.get(url);
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', url.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const evidence: Record<string, unknown> = { frameworks: {} };

    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        args: ['--force-renderer-accessibility'],
      });
      for (const framework of ['react', 'vue'] as const) {
        const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        await page.goto(`${base}/${framework}`);
        await page.waitForSelector('[data-case] .flow-notice', { timeout: 20000 });

        const domRows: unknown[] = [];
        for (const c of cases) {
          const row = await page.locator(`[data-case="${c.id}"]`).evaluate((section) => {
            const root = section.querySelector('.flow-notice') as HTMLElement | null;
            const summary = root?.tagName === 'DETAILS' ? root.querySelector('summary') : null;
            const heading = summary ?? root;
            const strong = heading?.querySelector('strong');
            const chip = heading?.querySelector('.flow-status');
            return {
              rootTag: root?.tagName.toLowerCase(),
              strong: strong?.textContent ?? null,
              legacyMarker: strong?.getAttribute('data-notice-legacy'),
              chip: chip?.textContent ?? null,
              chipStatus: chip?.getAttribute('data-status'),
              chipAriaHidden: chip?.getAttribute('aria-hidden'),
              headingText: heading?.textContent ?? null,
              hasSummary: Boolean(summary),
            };
          });
          domRows.push({ id: c.id, ...row });

          assert.equal(row.strong, c.expectStrong, `${framework}/${c.id} strong`);
          if (c.expectChip) {
            assert.equal(row.chip, c.expectChip, `${framework}/${c.id} chip`);
            assert.equal(row.chipStatus, c.status, `${framework}/${c.id} chip data-status`);
            assert.equal(row.chipAriaHidden, null, `${framework}/${c.id} chip stays accessible`);
          } else {
            assert.equal(row.chip, null, `${framework}/${c.id} must not render a chip`);
          }
          if (c.legacy) {
            assert.equal(
              row.legacyMarker,
              '0.15.8-turn-outcome',
              `${framework}/${c.id} legacy marker`,
            );
          }
          if (c.dedupe && c.stateToken) {
            const occurrences = (row.headingText ?? '').split(c.stateToken).length - 1;
            assert.equal(occurrences, 1, `${framework}/${c.id} state token appears once`);
          }
        }

        // Screen-reader AX names are captured while collapsed so the heading is
        // the only announced content for each notice.
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Accessibility.enable');
        const ax = await cdp.send('Accessibility.getFullAXTree');
        const axNames = ax.nodes.map((n) => n.name?.value).filter((v): v is string => Boolean(v));
        for (const doubled of ['失败失败', '中断中断', '已中断已中断']) {
          assert.equal(
            axNames.some((name) => name.includes(doubled)),
            false,
            `${framework} AX tree contains duplicated state ${doubled}`,
          );
        }
        for (const c of cases) {
          if (c.expectName) {
            assert.ok(
              axNames.some((name) => name.replace(/\s+/g, '') === c.expectName),
              `${framework} AX name ${c.expectName} missing; names=${JSON.stringify(axNames)}`,
            );
          }
        }

        // Collapsed visual matrix across required widths and themes.
        for (const width of [360, 390, 1440]) {
          for (const theme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 900 });
            await page.evaluate(
              (value) => document.documentElement.setAttribute('data-theme', value),
              theme,
            );
            await page.waitForTimeout(80);
            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth,
            );
            assert.ok(overflow <= 1, `${framework} overflow at ${width}/${theme}: ${overflow}px`);
            await page.screenshot({
              path: resolve(`dist/notice-status-${framework}-${width}-${theme}.png`),
              fullPage: true,
            });
          }
        }

        // Expand every disclosure and verify the structured detail is retained.
        const detailRows: unknown[] = [];
        for (const c of cases) {
          if (c.detail === undefined) continue;
          const summary = page.locator(`[data-case="${c.id}"] details.flow-notice > summary`);
          await summary.click();
          const detailEl = page.locator(`[data-case="${c.id}"] .flow-value`).first();
          await detailEl.waitFor({ state: 'visible' });
          const text = (await detailEl.innerText()).trim();
          assert.ok(text.includes(c.detail), `${framework}/${c.id} detail preserved`);
          detailRows.push({ id: c.id, detailText: text });
        }
        await page.setViewportSize({ width: 390, height: 900 });
        await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
        await page.screenshot({
          path: resolve(`dist/notice-status-${framework}-expanded-390-light.png`),
          fullPage: true,
        });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.screenshot({
          path: resolve(`dist/notice-status-${framework}-expanded-1440-light.png`),
          fullPage: true,
        });

        assert.deepEqual(pageErrors, [], `${framework} page errors: ${pageErrors.join('; ')}`);
        evidence.frameworks[framework] = { domRows, detailRows, axNames };
        await page.close();
      }

      await mkdir(resolve('dist'), { recursive: true });
      await writeFile(
        resolve('dist/notice-status-dom.json'),
        JSON.stringify(evidence, null, 2),
        'utf8',
      );
    } finally {
      await browser?.close();
      await new Promise<void>((closeResolve) => server.close(() => closeResolve()));
    }
  },
);
