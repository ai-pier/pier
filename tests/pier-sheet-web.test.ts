import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { chromium, type Page } from 'playwright';

// PierSheet (WP0): native <dialog> bottom sheet shared by React and Vue.
// Measured at 390x844 in light and dark: open/close, Esc, backdrop dismissal,
// drag-out safety, focus containment and restoration, safe-area padding,
// token-driven contrast and no horizontal overflow. The sheet must never touch
// window.history — the host navigation stack owns it.

interface SheetHarness {
  changes: boolean[];
  history: Record<'pushState' | 'replaceState' | 'back' | 'forward' | 'go', number>;
}

declare global {
  interface Window {
    __sheet: SheetHarness;
  }
}

const WIDTH = 390;
const HEIGHT = 844;
const LONG_TOKEN = 'unbroken-'.repeat(40);

const reactHarness = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSheet } from './src/index.ts';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const snap = params.get('snap') === 'full' ? 'full' : 'auto';
const locked = params.get('locked') === '1';
const passTheme = params.get('noprop') !== '1';
document.documentElement.dataset.theme = theme;
document.documentElement.style.colorScheme = theme;
const calls = { pushState: 0, replaceState: 0, back: 0, forward: 0, go: 0 };
for (const key of Object.keys(calls)) {
  const original = history[key].bind(history);
  history[key] = (...args) => { calls[key] += 1; return original(...args); };
}
window.__sheet = { changes: [], history: calls };

function App() {
  const [open, setOpen] = useState(false);
  return (
    <main style={{ padding: 16 }}>
      <button type="button" data-testid="open-sheet" onClick={() => setOpen(true)}>Open sheet</button>
      <p data-testid="background-copy">Background content that must stay inert while the sheet is open.</p>
      <PierSheet
        open={open}
        onOpenChange={(next) => {
          window.__sheet.changes.push(next);
          if (!locked) setOpen(next);
        }}
        title="会话操作 · Session actions"
        snap={snap}
        theme={passTheme ? theme : undefined}
        testId="sheet"
      >
        <button type="button" data-testid="sheet-action-a">Action A</button>
        <button type="button" data-testid="sheet-action-b">Action B</button>
        <p data-testid="sheet-text">${LONG_TOKEN}</p>
      </PierSheet>
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
`;

const vueHarness = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PierSheet } from '@ai-pier/vue';

const App = defineComponent({
  setup() {
    const open = ref(false);
    window.__sheet = { changes: [], history: {} };
    return () =>
      h('main', { style: 'padding:16px' }, [
        h('button', { type: 'button', 'data-testid': 'open-sheet', onClick: () => { open.value = true; } }, 'Open'),
        h(
          PierSheet,
          {
            open: open.value,
            'onUpdate:open': (next) => { open.value = next; },
            onOpenChange: (next) => window.__sheet.changes.push(next),
            title: 'Vue sheet',
            testId: 'sheet',
          },
          { default: () => h('p', { 'data-testid': 'vue-sheet-content' }, 'Vue slot content') },
        ),
      ]);
  },
});
createApp(App).mount('#root');
`;

async function bundle(options: BuildOptions): Promise<Uint8Array> {
  const result = await build({ ...options, bundle: true, write: false, logLevel: 'silent' });
  const file = result.outputFiles?.[0];
  assert.ok(file, 'esbuild must emit one output file');
  return file.contents;
}

const define = {
  'process.env.NODE_ENV': '"production"',
  __VUE_OPTIONS_API__: 'true',
  __VUE_PROD_DEVTOOLS__: 'false',
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
};

async function buildAssets(): Promise<Map<string, { type: string; body: Uint8Array | string }>> {
  const reactCss = await bundle({ entryPoints: [resolve('packages/react/src/flow.css')] });
  const vueCss = await bundle({
    entryPoints: [resolve('packages/vue/styles.css')],
    alias: { '@ai-pier/react/styles.css': resolve('packages/react/src/flow.css') },
  });
  for (const css of [reactCss, vueCss]) {
    const text = Buffer.from(css).toString('utf8');
    assert.match(text, /\.pier-sheet\b/, 'styles.css must bundle pier-sheet.css');
    assert.match(text, /padding-bottom: env\(safe-area-inset-bottom\)/);
  }
  const reactJs = await bundle({
    stdin: {
      contents: reactHarness,
      sourcefile: 'pier-sheet-react.tsx',
      resolveDir: resolve('packages/react'),
      loader: 'tsx',
    },
    format: 'esm',
    jsx: 'automatic',
    define,
  });
  const vueJs = await bundle({
    stdin: {
      contents: vueHarness,
      sourcefile: 'pier-sheet-vue.js',
      resolveDir: resolve('packages/vue'),
    },
    format: 'esm',
    jsx: 'automatic',
    nodePaths: [resolve('packages/vue/node_modules'), resolve('node_modules')],
    alias: { '@ai-pier/vue': resolve('packages/vue/src/index.ts') },
    define,
  });
  const page = (script: string, css: string) =>
    `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><link rel="stylesheet" href="${css}"><style>body{margin:0;background:Canvas;color:CanvasText;font-family:system-ui,sans-serif}</style></head><body><div id="root"></div><script type="module" src="${script}"></script></body></html>`;
  return new Map<string, { type: string; body: Uint8Array | string }>([
    ['/', { type: 'text/html; charset=utf-8', body: page('/react.js', '/react.css') }],
    ['/vue', { type: 'text/html; charset=utf-8', body: page('/vue.js', '/vue.css') }],
    ['/react.js', { type: 'text/javascript', body: reactJs }],
    ['/vue.js', { type: 'text/javascript', body: vueJs }],
    ['/react.css', { type: 'text/css', body: reactCss }],
    ['/vue.css', { type: 'text/css', body: vueCss }],
  ]);
}

function luminance(color: string): number {
  const channels = /^rgba?\((\d+), (\d+), (\d+)/.exec(color);
  assert.ok(channels, `expected rgb color, got ${color}`);
  const [r, g, b] = channels.slice(1, 4).map((value) => {
    const v = Number(value) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

async function isOpen(page: Page): Promise<boolean> {
  return page.getByTestId('sheet').evaluate((el) => (el as HTMLDialogElement).open);
}

async function openSheet(page: Page): Promise<void> {
  await page.getByTestId('open-sheet').click();
  await page.waitForFunction(() => document.querySelector('dialog')?.matches(':modal') === true);
  // Measure geometry only after the rise animation settles.
  await page.waitForFunction(() =>
    document
      .querySelector('dialog')!
      .getAnimations()
      .every((animation) => animation.playState === 'finished'),
  );
}

async function changes(page: Page): Promise<boolean[]> {
  return page.evaluate(() => [...window.__sheet.changes]);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const dialog = document.querySelector('dialog')!;
    const body = dialog.querySelector('.pier-sheet-body')!;
    return {
      doc: document.documentElement.scrollWidth,
      dialog: dialog.scrollWidth - dialog.clientWidth,
      body: body.scrollWidth - body.clientWidth,
    };
  });
  assert.ok(overflow.doc <= WIDTH, `${label}: document scrollWidth ${overflow.doc}`);
  assert.ok(overflow.dialog <= 0, `${label}: dialog overflows by ${overflow.dialog}px`);
  assert.ok(overflow.body <= 0, `${label}: sheet body overflows by ${overflow.body}px`);
}

test(
  'PierSheet: native dialog bottom sheet at 390x844 light/dark',
  { timeout: 180_000 },
  async (t) => {
    const assets = await buildAssets();
    const server = createServer((req, res) => {
      const asset = assets.get(new URL(req.url ?? '/', 'http://localhost').pathname);
      if (!asset) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', asset.type);
      res.end(asset.body);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    await mkdir(resolve('dist/pier-sheet-visual'), { recursive: true });

    for (const theme of ['light', 'dark'] as const) {
      await t.test(`${theme}: open, focus, tokens, safe area, dismissal`, async () => {
        const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(`${origin}/?theme=${theme}`);
        await page.getByTestId('open-sheet').waitFor();
        const historyLength = await page.evaluate(() => history.length);
        assert.equal(await isOpen(page), false, 'sheet starts closed');
        assert.equal(await page.getByTestId('sheet').isVisible(), false);

        await openSheet(page);
        const box = await page.getByTestId('sheet').boundingBox();
        assert.ok(box, 'open sheet has a box');
        assert.ok(
          Math.abs(box.y + box.height - HEIGHT) <= 1,
          `anchored to bottom: ${JSON.stringify(box)}`,
        );
        assert.ok(
          box.x >= 0 && box.x + box.width <= WIDTH + 0.5,
          `within viewport: ${JSON.stringify(box)}`,
        );
        assert.ok(Math.abs(box.width - WIDTH) <= 1, `full-width on phones: ${box.width}`);
        assert.ok(box.y >= 48, `auto snap keeps a top gap: ${box.y}`);
        const handle = await page.getByTestId('pier-sheet-handle').boundingBox();
        assert.ok(handle && handle.width >= 32 && handle.height >= 3, 'drag handle is visible');
        assert.ok(handle.y < box.y + 20, 'handle sits at the top of the sheet');
        assert.equal(
          await page.getByTestId('sheet').getAttribute('aria-labelledby'),
          await page.locator('.pier-sheet-title').getAttribute('id'),
        );
        await assertNoHorizontalOverflow(page, theme);

        // Safe area: the declared rule pads by env(); emulated insets resolve to 0.
        const safeArea = await page.evaluate(() => {
          const found: string[] = [];
          const visit = (rules: CSSRuleList) => {
            for (const rule of Array.from(rules)) {
              if (rule instanceof CSSStyleRule && /\.pier-sheet$/.test(rule.selectorText)) {
                found.push(rule.style.getPropertyValue('padding-bottom'));
              }
              if ('cssRules' in rule) visit((rule as CSSGroupingRule).cssRules);
            }
          };
          for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules);
          const computed = getComputedStyle(document.querySelector('dialog')!).paddingBottom;
          return { found, computed };
        });
        assert.ok(
          safeArea.found.some((value) => value.includes('env(safe-area-inset-bottom')),
          `padding-bottom must use env(safe-area-inset-bottom): ${safeArea.found.join(' | ')}`,
        );
        assert.equal(safeArea.computed, '0px');

        // Theme tokens: readable ink on the themed surface, never white-on-white.
        const colors = await page.evaluate(() => {
          const dialog = document.querySelector('dialog')!;
          const read = (el: Element) => getComputedStyle(el).color;
          return {
            background: getComputedStyle(dialog).backgroundColor,
            ink: read(dialog),
            title: read(dialog.querySelector('.pier-sheet-title')!),
            close: read(dialog.querySelector('.pier-sheet-close')!),
            handle: getComputedStyle(dialog.querySelector('.pier-sheet-handle')!).backgroundColor,
          };
        });
        const bgLum = luminance(colors.background);
        assert.ok(
          theme === 'dark' ? bgLum < 0.08 : bgLum > 0.85,
          `${theme} surface ${colors.background}`,
        );
        assert.ok(
          contrast(colors.background, colors.ink) >= 7,
          `ink contrast ${JSON.stringify(colors)}`,
        );
        assert.ok(contrast(colors.background, colors.title) >= 7, `title contrast ${colors.title}`);
        assert.ok(contrast(colors.background, colors.close) >= 3, `close contrast ${colors.close}`);
        assert.notEqual(colors.handle, 'rgba(0, 0, 0, 0)', 'handle is painted');
        await page.screenshot({
          path: resolve('dist/pier-sheet-visual', `sheet-${theme}-390.png`),
        });

        // Focus is contained in the modal sheet; the background stays inert.
        assert.ok(
          await page.evaluate(() =>
            document.querySelector('dialog')!.contains(document.activeElement),
          ),
          'initial focus moves into the sheet',
        );
        for (let i = 0; i < 6; i += 1) {
          await page.keyboard.press('Tab');
          const where = await page.evaluate(() => {
            const active = document.activeElement;
            if (!active || active === document.body) return 'body';
            return document.querySelector('dialog')!.contains(active) ? 'sheet' : 'outside';
          });
          assert.notEqual(where, 'outside', `Tab #${i + 1} escaped the sheet`);
        }

        // Esc requests close through onOpenChange and restores focus to the opener.
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog')!.open);
        assert.deepEqual(await changes(page), [false]);
        assert.equal(
          await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
          'open-sheet',
          'focus returns to the opener',
        );

        // A press inside the sheet never dismisses it, even when dragged out.
        await openSheet(page);
        await page.getByTestId('sheet-text').click();
        const text = (await page.getByTestId('sheet-text').boundingBox())!;
        await page.mouse.move(text.x + 10, text.y + 5);
        await page.mouse.down();
        await page.mouse.move(WIDTH / 2, 16, { steps: 4 });
        await page.mouse.up();
        assert.equal(await isOpen(page), true, 'drag from inside to backdrop keeps the sheet');
        assert.deepEqual(await changes(page), [false]);

        // Backdrop click requests close.
        await page.mouse.click(WIDTH / 2, 16);
        await page.waitForFunction(() => !document.querySelector('dialog')!.open);
        assert.deepEqual(await changes(page), [false, false]);

        // Close button requests close.
        await openSheet(page);
        await page.getByTestId('pier-sheet-close').click();
        await page.waitForFunction(() => !document.querySelector('dialog')!.open);
        assert.deepEqual(await changes(page), [false, false, false]);

        const historyCalls = await page.evaluate(() => window.__sheet.history);
        assert.deepEqual(historyCalls, {
          pushState: 0,
          replaceState: 0,
          back: 0,
          forward: 0,
          go: 0,
        });
        assert.equal(await page.evaluate(() => history.length), historyLength);
        assert.deepEqual(errors, []);
        await page.close();
      });
    }

    await t.test('dark tokens inherit from the host theme without a theme prop', async () => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.goto(`${origin}/?theme=dark&noprop=1`);
      await openSheet(page);
      const colors = await page.evaluate(() => {
        const css = getComputedStyle(document.querySelector('dialog')!);
        return { background: css.backgroundColor, ink: css.color };
      });
      assert.ok(luminance(colors.background) < 0.08, `inherited dark surface ${colors.background}`);
      assert.ok(contrast(colors.background, colors.ink) >= 7, JSON.stringify(colors));
      await page.close();
    });

    await t.test('snap=full fills the viewport below a safe top gap', async () => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      await page.goto(`${origin}/?theme=light&snap=full`);
      await openSheet(page);
      const box = (await page.getByTestId('sheet').boundingBox())!;
      assert.ok(Math.abs(box.y - 12) <= 1, `full sheet top ${box.y}`);
      assert.ok(
        Math.abs(box.y + box.height - HEIGHT) <= 1,
        `full sheet bottom ${box.y + box.height}`,
      );
      await assertNoHorizontalOverflow(page, 'full');
      await page.close();
    });

    await t.test('controlled: Esc only requests close; the host decides', async () => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      await page.goto(`${origin}/?theme=light&locked=1`);
      await openSheet(page);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.__sheet.changes.length === 1);
      assert.equal(await isOpen(page), true, 'host kept open=true, so the sheet stays open');
      await page.close();
    });

    await t.test('Vue bridge: default slot content, v-model:open and Esc', async () => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`${origin}/vue`);
      await openSheet(page);
      await page.getByTestId('sheet').getByTestId('vue-sheet-content').waitFor();
      assert.equal(await page.getByTestId('vue-sheet-content').textContent(), 'Vue slot content');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog')!.open);
      assert.deepEqual(await changes(page), [false]);
      await openSheet(page);
      await page.mouse.click(WIDTH / 2, 16);
      await page.waitForFunction(() => !document.querySelector('dialog')!.open);
      assert.deepEqual(await changes(page), [false, false]);
      assert.deepEqual(errors, []);
      await page.close();
    });
  },
);
