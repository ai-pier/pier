import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

interface Manifest {
  name: string;
  short_name: string;
  display: string;
  start_url: string;
  scope: string;
  background_color: string;
  theme_color: string;
  icons: { src: string; sizes: string; type: string }[];
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pier-mobile-pwa-'));
  const session: NativeSession = {
    nativeId: '11111111-1111-4111-8111-111111111111',
    title: '移动端浏览器回归',
    activity: { state: 'idle' },
    cwd: directory,
    updatedAt: new Date().toISOString(),
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return {
        session,
        messages: Array.from({ length: 48 }, (_, i) => ({
          id: 'mobile-' + i,
          role: i % 2 ? ('assistant' as const) : ('user' as const),
          text: '核对窄屏、主题与内部滚动边界 ' + i,
        })),
        access: { mode: 'reply' },
      };
    },
    async send() {
      assert.fail('Read-only mobile PWA regression must not send');
    },
  };
  const service = new PierService([{ adapter, source: 'mobile-pwa' }], () => true);
  const id = (await service.list()).sessions[0].id;
  const journal = new SendJournal(directory);
  const server = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const thread = base + '/#token=' + journal.token + '&session=' + encodeURIComponent(id);
  return { browser, base, thread };
}

async function assertTheme(page: Page, theme: 'light' | 'dark') {
  await page.waitForFunction(
    (expected) =>
      document.documentElement.dataset.theme === expected &&
      document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ===
        getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim(),
    theme,
  );
  const colors = await page.evaluate(() => {
    const content = document.querySelector('meta[name="theme-color"]')!.getAttribute('content')!;
    const sample = document.createElement('div');
    sample.style.backgroundColor = content;
    document.body.append(sample);
    const actual = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return {
      content,
      actual,
      frame: getComputedStyle(document.querySelector('.app-frame')!).backgroundColor,
      header: getComputedStyle(document.querySelector('.thread-head')!).backgroundColor,
      scheme: document.querySelector('meta[name="color-scheme"]')!.getAttribute('content'),
    };
  });
  assert.equal(colors.content, theme === 'dark' ? '#14171e' : '#ffffff');
  assert.equal(colors.actual, colors.frame);
  assert.equal(colors.actual, colors.header);
  assert.equal(colors.scheme, theme);
}

test('public PWA resources and 390px touch workbench work in light and dark modes', async (t) => {
  const { browser, base, thread } = await fixture(t);
  const screenshots = resolve('node_modules/.cache/mobile-pwa');
  await mkdir(screenshots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await t.test(theme, async () => {
      const context = await browser.newContext({
        ...devices['iPhone 13'],
        viewport: { width: 390, height: 844 },
        colorScheme: theme,
      });
      try {
        // This context has never logged in. Manifest and icons are data-free public dist assets.
        const response = await context.request.get(base + '/manifest.webmanifest');
        assert.equal(response.status(), 200);
        assert.match(response.headers()['content-type'], /^application\/manifest\+json\b/);
        const manifest = (await response.json()) as Manifest;
        assert.equal(manifest.name, 'AI Pier');
        assert.equal(manifest.short_name, 'Pier');
        assert.equal(manifest.display, 'standalone');
        assert.equal(manifest.start_url, './');
        assert.equal(manifest.scope, './');
        assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
        assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
        assert.ok(manifest.icons.length >= 3);
        for (const icon of manifest.icons) {
          const resource = await context.request.get(
            new URL(icon.src, base + '/manifest.webmanifest').href,
          );
          assert.equal(resource.status(), 200);
          assert.ok(resource.headers()['content-type'].startsWith(icon.type));
        }
        assert.equal((await context.request.get(base + '/api/sessions')).status(), 401);
        assert.equal((await context.request.get(base + '/.env')).status(), 404);

        await context.addInitScript((value) => {
          if (localStorage.getItem('ai-pier.theme') === null) {
            localStorage.setItem('ai-pier.theme', value);
          }
        }, theme);
        const page = await context.newPage();
        await page.goto(thread);
        await page.locator('.transcript [data-message-id]').first().waitFor();
        await assertTheme(page, theme);
        assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
        assert.equal(
          await page.locator('meta[name="mobile-web-app-capable"]').getAttribute('content'),
          'yes',
        );
        const layout = await page.evaluate(() => ({
          body: getComputedStyle(document.body).overscrollBehaviorY,
          html: getComputedStyle(document.documentElement).overscrollBehaviorY,
          transcript: getComputedStyle(document.querySelector('.transcript')!).overscrollBehaviorY,
          height: document.querySelector('.app-frame')!.getBoundingClientRect().height,
          viewport: innerHeight,
          units: getComputedStyle(document.body).getPropertyValue('--pier-vv-height').trim(),
          expectedUnits: CSS.supports('height', '100dvh') ? '100dvh' : '100vh',
          overflow: document.documentElement.scrollWidth - innerWidth,
        }));
        assert.equal(layout.body, 'none');
        assert.equal(layout.html, 'none');
        assert.equal(layout.transcript, 'contain');
        assert.equal(layout.height, layout.viewport);
        assert.equal(layout.units, layout.expectedUnits);
        assert.equal(layout.overflow, 0);
        await page.screenshot({ path: join(screenshots, theme + '.png') });
        const next = theme === 'light' ? 'dark' : 'light';
        await page.getByRole('button', { name: /切换到.*模式|Switch to.*mode/ }).click();
        await assertTheme(page, next);
        await page.reload();
        await page.locator('.transcript [data-message-id]').first().waitFor();
        await assertTheme(page, next);
        await page.locator('.thread-head .back').click();
        await page.locator('.shell.is-mobile-sidebar-open').waitFor();
        const beforeGesture = page.url();
        const touch = await context.newCDPSession(page);
        await touch.send('Input.synthesizeScrollGesture', {
          x: 160,
          y: 100,
          yDistance: 180,
          gestureSourceType: 'touch',
        });
        assert.equal(page.url(), beforeGesture);
        assert.equal(await page.evaluate(() => scrollY), 0);
        await page.screenshot({ path: join(screenshots, next + '-drawer.png') });
        await touch.detach();
      } finally {
        await context.close();
      }
    });
  }
  t.diagnostic('390px iPhone touch screenshots: ' + screenshots);
});

test('viewport CSS keeps 100vh/body protection without modern supports and leaves embed hosts alone', async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const viewportCss = await readFile('apps/web/src/viewport.css', 'utf8');
  await page.setContent('<body data-pier-workbench><div class="app-frame"></div></body>');
  await page.addStyleTag({ content: viewportCss });
  await page.addStyleTag({ content: '.app-frame{height:var(--pier-vv-height)}' });
  // Remove exactly the rules an old parser cannot apply, without replacing the production body rule.
  await page.evaluate(() => {
    const sheet = document.styleSheets[0];
    for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
      const rule = sheet.cssRules[i];
      if (
        (rule instanceof CSSSupportsRule && rule.conditionText.includes('100dvh')) ||
        (rule instanceof CSSStyleRule && rule.selectorText.includes(':has('))
      ) {
        sheet.deleteRule(i);
      }
    }
  });
  const legacy = await page.evaluate(() => ({
    unit: getComputedStyle(document.body).getPropertyValue('--pier-vv-height').trim(),
    body: getComputedStyle(document.body).overscrollBehaviorY,
    html: getComputedStyle(document.documentElement).overscrollBehaviorY,
    height: document.querySelector('.app-frame')!.getBoundingClientRect().height,
    viewport: innerHeight,
  }));
  assert.equal(legacy.unit, '100vh');
  assert.equal(legacy.body, 'none');
  assert.equal(legacy.html, 'auto');
  assert.equal(legacy.height, legacy.viewport);

  await page.setContent('<body><div data-pier-embed><div class="dlg-embed-body">Embed</div></div>');
  await page.addStyleTag({ content: viewportCss });
  await page.addStyleTag({ content: await readFile('packages/react/src/embed.css', 'utf8') });
  const host = await page.evaluate(() => ({
    body: getComputedStyle(document.body).overscrollBehaviorY,
    html: getComputedStyle(document.documentElement).overscrollBehaviorY,
    units: getComputedStyle(document.body).getPropertyValue('--pier-vv-height'),
    embed: getComputedStyle(document.querySelector('.dlg-embed-body')!).overscrollBehaviorY,
  }));
  assert.deepEqual(host, { body: 'auto', html: 'auto', units: '', embed: 'contain' });
});
