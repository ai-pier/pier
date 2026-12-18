import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium } from 'playwright';

const longToken = 'x'.repeat(900);
const detail = [
  'Turn failed: native runtime exited with code 1',
  JSON.stringify({
    code: 'runtime_crashed',
    message: 'unexpected end of JSON input while reading stream',
    path:
      '/data00/home/someone/.local/share/pier/runtimes/codex/sessions/2026/12/18/' +
      'a'.repeat(120) +
      '.jsonl',
    stack:
      'Error: boom\n    at Module.job (/very/long/directory/name/node_modules/@vendor/runtime/dist/worker.js:1234:56789)',
  }),
  longToken,
].join('\n');

const reactSource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Notice } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
import '@ai-pier/react/primitives.css';

const App = () => createElement(
  'div',
  { 'data-pier-ui': '', style: { padding: '12px', minHeight: '100vh', background: 'var(--pier-surface)', color: 'var(--pier-text)' } },
  createElement(Notice, {
    notice: { kind: 'notice', title: 'Turn Error', detail: ${JSON.stringify(detail)} },
    text: '',
  }),
);
createRoot(document.getElementById('root')).render(createElement(App));
`;

test(
  'error detail pre wraps long JSON and paths at 390px and 1440px in light and dark',
  { timeout: 60000 },
  async () => {
    const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));
    const bundle = await build({
      stdin: {
        contents: reactSource,
        sourcefile: 'error-wrap.ts',
        resolveDir: reactDir,
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'error-wrap',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/error-wrap.css"></head>' +
            '<body style="margin:0"><div id="root"></div><script type="module" src="/error-wrap.js"></script></body></html>',
        );
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(base + '/');
      await page.locator('.flow-notice summary').click();
      const pre = page.locator('.flow-notice .flow-value pre');
      await pre.waitFor();

      for (const width of [390, 1440]) {
        for (const theme of ['light', 'dark'] as const) {
          await page.setViewportSize({ width, height: 844 });
          await page.evaluate(
            (value) => document.documentElement.setAttribute('data-theme', value),
            theme,
          );
          await page.waitForTimeout(60);
          const metrics = await pre.evaluate((el) => {
            const style = getComputedStyle(el);
            return {
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              whiteSpace: style.whiteSpace,
              overflowWrap: style.overflowWrap,
              wordBreak: style.wordBreak,
              pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          assert.equal(metrics.whiteSpace, 'pre-wrap', `white-space at ${width}/${theme}`);
          assert.ok(
            metrics.overflowWrap === 'anywhere' || metrics.overflowWrap === 'break-word',
            `overflow-wrap at ${width}/${theme}: ${metrics.overflowWrap}`,
          );
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `pre overflows at ${width}/${theme}: scroll=${metrics.scrollWidth} client=${metrics.clientWidth}`,
          );
          assert.ok(
            metrics.pageOverflow <= 1,
            `page horizontally overflows at ${width}/${theme}: ${metrics.pageOverflow}px`,
          );
          await page.screenshot({
            path: `/tmp/pier-error-wrap-${width}-${theme}.png`,
            fullPage: true,
          });
        }
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  },
);
