import assert from 'node:assert/strict';
import test from 'node:test';
import { headerDensity } from '../apps/web/src/thread-header/useHeaderDensity.ts';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

// Regression for the v0.15.5 dark-mode cockpit finding: the header action
// triggers (.pier-sp-tools-trigger and plugin classed .icon-button triggers
// such as the matters entry) inherited --ink-secondary and painted
// rgb(156,163,175) in dark mode, visibly dimmer than the peer controls.
// The shared session.header.actions token now owns a high-contrast resting
// ink in both themes. This suite bundles the real react stylesheet and
// measures computed color/contrast at desktop and narrow widths.

interface ColorPair {
  ink: string;
  background: string;
}

const EXPECTED_INK: Record<'dark' | 'light', string> = {
  dark: 'rgb(229, 231, 235)', // #e5e7eb
  light: 'rgb(75, 85, 99)', // #4b5563
};

function luminance(color: string): number {
  const channels = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  assert.ok(channels, `expected opaque rgb color, got ${color}`);
  const [r, g, b] = channels!.slice(1).map((value) => {
    const v = Number(value) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(background: string, foreground: string): number {
  const bg = luminance(background);
  const fg = luminance(foreground);
  return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
}

async function bundleStyles(): Promise<string> {
  const result = await build({
    entryPoints: [new URL('../packages/react/src/flow.css', import.meta.url).pathname],
    bundle: true,
    write: false,
    minify: false,
  });
  const css = result.outputFiles?.[0]
    ? Buffer.from(result.outputFiles[0].contents).toString('utf8')
    : undefined;
  assert.ok(
    css && css.includes('data-pier-slot'),
    'flow.css bundle must emit the header slot styles',
  );
  return css;
}

function pageHtml(theme: 'dark' | 'light', css: string): string {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<style>${css}</style>
<style>html,body{margin:0;padding:12px;background:${theme === 'dark' ? '#0f1218' : '#ffffff'}}</style>
</head>
<body>
  <div data-pier-theme="${theme}">
    <div data-pier-slot="session.header.actions"${theme === 'light' ? ' data-pier-theme="light"' : ''}>
      <button type="button" class="pier-sp-tools-trigger" data-testid="tools-trigger">
        <span class="pier-sp-tools-label">工具</span>
      </button>
      <details class="head-menu matter-entry">
        <summary class="icon-button matter-entry-trigger" data-testid="matter-trigger">
          <span class="matter-entry-label">事项与归属</span>
        </summary>
      </details>
    </div>
    <!-- Standalone mounts (plugin launchers rendered outside the header slot)
         must resolve the same high-contrast resting ink via the light-dark
         fallback and the theme-scoped color-scheme rules. -->
    <div class="standalone-row">
      <button type="button" class="pier-sp-tools-trigger" data-testid="standalone-tools-trigger">
        工具
      </button>
      <button type="button" class="pier-sp-plugin-launch" data-testid="standalone-plugin-launch">
        插件
      </button>
    </div>
  </div>
</body></html>`;
}

async function readColors(page: Page, testId: string): Promise<ColorPair> {
  return page.locator(`[data-testid="${testId}"]`).evaluate((el) => {
    const css = getComputedStyle(el);
    return { ink: css.color, background: css.backgroundColor };
  });
}

test(
  'header action triggers keep high-contrast resting ink in light and dark at 1440 and 390',
  { timeout: 90_000 },
  async (t) => {
    const css = await bundleStyles();
    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const theme of ['dark', 'light'] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.emulateMedia({ colorScheme: theme });
      await page.setContent(pageHtml(theme, css), { waitUntil: 'load' });
      await page.locator('[data-testid="tools-trigger"]').waitFor();

      for (const testId of ['tools-trigger', 'matter-trigger']) {
        const colors = await readColors(page, testId);
        assert.equal(
          colors.ink,
          EXPECTED_INK[theme],
          `${theme} ${testId} resting ink must use the shared header-action token, got ${colors.ink}`,
        );
        const ratio = contrastRatio(colors.background, colors.ink);
        assert.ok(
          ratio >= 4.5,
          `${theme} ${testId} contrast ${ratio.toFixed(2)} against ${colors.background}`,
        );
      }

      // Out-of-slot standalone triggers must not fall back to muted ink.
      for (const testId of ['standalone-tools-trigger', 'standalone-plugin-launch']) {
        const colors = await readColors(page, testId);
        assert.equal(
          colors.ink,
          EXPECTED_INK[theme],
          `${theme} ${testId} standalone ink must use the high-contrast fallback, got ${colors.ink}`,
        );
        const ratio = contrastRatio(colors.background, colors.ink);
        assert.ok(
          ratio >= 4.5,
          `${theme} ${testId} contrast ${ratio.toFixed(2)} against ${colors.background}`,
        );
      }

      // The reported defect was visible at the 390px cockpit width too; the
      // row must stay on one line without horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${theme} 390px overflow: ${overflow}px`);
      const sameInk = await readColors(page, 'matter-trigger');
      assert.equal(sameInk.ink, EXPECTED_INK[theme]);
      await page.close();
    }
  },
);

test('container bands use exact initial cutoffs and 16px of hysteresis in both directions', () => {
  for (const [boundary, below, above] of [
    [560, 'stacked', 'compact'],
    [720, 'compact', 'medium'],
    [960, 'medium', 'full'],
  ] as const) {
    assert.equal(headerDensity(boundary - 1), below);
    assert.equal(headerDensity(boundary), above);
    assert.equal(headerDensity(boundary + 15, below), below);
    assert.equal(headerDensity(boundary + 16, below), above);
    assert.equal(headerDensity(boundary - 16, above), above);
    assert.equal(headerDensity(boundary - 17, above), below);
  }
  assert.equal(headerDensity(510, 'full'), 'stacked');
  assert.equal(headerDensity(1100, 'stacked'), 'full');
});

test('host ghost actions and context hover contrast in both themes and all slot densities', async (t) => {
  const result = await build({
    stdin: {
      contents: [
        'packages/react/src/plugin-header.css',
        'apps/web/src/design-system.css',
        'apps/web/src/thread-header/header.css',
        'apps/web/src/mobile/thread-head-mobile.css',
        'plugins/matters/src/web/styles/thread-actions.css',
        'plugins/usage/src/web/style.css',
      ]
        .map((file) => `@import './${file}';`)
        .join('\n'),
      loader: 'css',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
  });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const density of ['inline', 'menu', 'sheet']) {
      await page.setViewportSize({ width: density === 'sheet' ? 390 : 1440, height: 844 });
      await page.setContent(`<html data-theme="${theme}"><style>${result.outputFiles[0].text}</style>
        <body><header class="thread-head"><div class="thread-head-actions">
          <button class="pier-sp-tools-trigger" data-testid="tools">⊞</button>
          <button class="icon-button" data-testid="more">⋯</button>
        </div></header>
        <div class="thread-head-plugins" data-pier-header-density="${density}">
          <div style="display:contents" data-pier-slot="session.header.actions" data-pier-theme="${theme}">
            <details class="head-menu matter-entry"><summary class="icon-button matter-entry-trigger" data-testid="context">事项</summary></details>
            <button class="pier-usage-badge" data-testid="usage">1.24B</button>
          </div>
        </div></body></html>`);
      for (const id of ['tools', 'more', 'context', 'usage']) {
        const item = page.getByTestId(id);
        await page.mouse.move(360, 500);
        await item.evaluate(async (el) => {
          await Promise.all(el.getAnimations().map((a) => a.finished));
        });
        assert.equal((await readColors(page, id)).background, 'rgba(0, 0, 0, 0)');
        await item.hover();
        await item.evaluate(async (el) => {
          await Promise.all(el.getAnimations().map((a) => a.finished));
        });
        const { background, ink } = await readColors(page, id);
        assert.ok(
          contrastRatio(background, ink) >= 4.5,
          `${theme} ${density} ${id}: ${background} / ${ink}`,
        );
      }
    }
  }
});
